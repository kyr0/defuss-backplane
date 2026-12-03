"""Bind the bucket, VM and auth master before creating or reopening the filesystem.

VERIFIED: a local S3 API test removed the enrolled filesystem header and prepare refused reinitialization.
"""
import json
import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

MARKER = "installation.json"


def missing(error):
    return error.response["Error"]["Code"] in {"404", "NoSuchKey", "NotFound", "NoSuchBucket"}


def prepare(bucket, region, owner, server_id, already_bound, master_hash):
    s3 = boto3.client("s3", region_name=region, endpoint_url=f"https://{region}.your-objectstorage.com",
                      config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                                    request_checksum_calculation="when_required",
                                    response_checksum_validation="when_required"))
    try:
        s3.head_bucket(Bucket=bucket)
    except ClientError as error:
        if already_bound or not missing(error):
            raise
        s3.create_bucket(Bucket=bucket, CreateBucketConfiguration={"LocationConstraint": region})
    acl = s3.get_bucket_acl(Bucket=bucket)
    if any(grant["Grantee"].get("URI", "").endswith(("/AllUsers", "/AuthenticatedUsers"))
           for grant in acl["Grants"]):
        raise ValueError("The deployment bucket must be private")
    try:
        policy = json.loads(s3.get_bucket_policy(Bucket=bucket)["Policy"])
        for rule in policy["Statement"]:
            principal = rule.get("Principal")
            if rule.get("Effect") == "Allow" and (principal == "*" or
                    (isinstance(principal, dict) and "*" in str(principal.get("AWS", "")))):
                raise ValueError("Remove anonymous access from the deployment bucket policy")
    except ClientError as error:
        if error.response["Error"]["Code"] != "NoSuchBucketPolicy":
            raise
    identity = {"installation": owner, "server": server_id, "master_sha256": master_hash}
    try:
        found = s3.get_object(Bucket=bucket, Key=MARKER)
        if json.load(found["Body"]) != identity:
            raise ValueError("Bucket belongs to a different installation or VM. Fence the old VM before recovery.")
    except ClientError as error:
        if already_bound or not missing(error):
            raise
        history = s3.list_object_versions(Bucket=bucket, MaxKeys=1)
        if history.get("Versions") or history.get("DeleteMarkers"):
            raise ValueError("Choose an empty dedicated private bucket or restore its original binding.")
        # Hetzner supports conditional PUT only before versioning. Never race for a versioned bucket.
        if s3.get_bucket_versioning(Bucket=bucket).get("Status"):
            raise ValueError("Use a new unversioned bucket for first enrollment. Deploy enables versioning.")
        s3.put_object(Bucket=bucket, Key=MARKER, IfNoneMatch="*", Body=json.dumps(identity).encode())
    if s3.get_bucket_versioning(Bucket=bucket).get("Status") != "Enabled":
        s3.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
    try:
        rules = s3.get_bucket_lifecycle_configuration(Bucket=bucket)["Rules"]
        if any(r["Status"] == "Enabled" and "Expiration" in r for r in rules):
            raise ValueError("Current-version expiry can destroy the live filesystem or its backups")
    except ClientError as error:
        if error.response["Error"]["Code"] != "NoSuchLifecycleConfiguration":
            raise
        s3.put_bucket_lifecycle_configuration(Bucket=bucket, LifecycleConfiguration={"Rules": [
            {"ID": "retain-old-versions", "Status": "Enabled", "Filter": {"Prefix": ""},
             "NoncurrentVersionExpiration": {"NoncurrentDays": 30}}]})
    # Even during recovery, a deleted header (or partial mkfs/restic init) must never trigger formatting.
    def empty_store(prefix, header):
        try:
            s3.head_object(Bucket=bucket, Key=prefix + header)
            return False
        except ClientError as error:
            if not missing(error):
                raise
        history = s3.list_object_versions(Bucket=bucket, Prefix=prefix, MaxKeys=1)
        if already_bound or history.get("Versions") or history.get("DeleteMarkers"):
            raise ValueError(f"{prefix}{header} missing in an established store. Recover its versions.")
        return True
    return empty_store("live/", "s3ql_params"), empty_store("backup/", "config")
