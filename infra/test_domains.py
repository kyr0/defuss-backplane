"""Offline checks for app manifests, deployable releases and atomic publication."""
import hashlib
import json
from pathlib import Path
import stat
import tarfile
import tempfile
import shlex
import unittest

from apps import build_app, load_apps
from controller import admin_command, cidrs, members_command
from files import appctl, public


class Domains(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        # resolve(): macOS's temporary directory sits behind the /var -> /private/var link, which the pointer checks follow.
        self.root = Path(temp.name).resolve()
        self.spec = self.root / "apps.yml"

    def read(self, *apps):
        self.spec.write_text(json.dumps({"apps": list(apps)}))
        return load_apps(self.spec, self.root)

    def test_domain_ownership_and_reserved_settings(self):
        first = {"name": "linear-clone", "port": 43180, "domains": ["tracker.example.org", "example.net"]}
        managed, = self.read(first)
        self.assertEqual(managed["env"]["PUBLIC_ORIGINS"], "https://tracker.example.org,https://example.net")
        self.assertEqual(managed["env"]["PUBLIC_ORIGIN"], "https://tracker.example.org")
        for override in ({"domains": ["*.example.org"]}, {"domains": ["https://a.example"]}, {"port": 43127},
                         {"domains": ["tracker.example.org"] * 2}, {"env": {"BACKPLANE_API_KEY": "test"}}):
            with self.subTest(override=override), self.assertRaises(ValueError):
                self.read(first | override)
        (self.root / "dist").mkdir()
        (self.root / "dist/server.js").touch()
        second = dict(name="notes", artifact=".", port=43181, domains=["notes.example.org"])
        self.assertEqual(len(self.read(first, second)), 2)
        self.assertEqual(self.read(second | {"name": "a_" * 24})[0]["name"], "a_" * 24)
        for override in ({"name": "a" * 49}, {"domains": first["domains"]}, {"name": first["name"]}, {"port": first["port"]}):
            with self.subTest(override=override), self.assertRaises(ValueError):
                self.read(first, second | override)
        self.assertEqual(self.read(), [])

    def test_same_release_is_reused_and_alias_changes_reach_the_app(self):
        site = self.root / "notes"
        (site / "dist").mkdir(parents=True)
        (site / "dist/server.js").write_text('console.log("notes")')
        (site / "input").mkdir()
        (site / "input/seed.json").write_text("{}")
        (site / ".env").write_text("PRIVATE=outside-the-release")
        cache = self.root / "cache"
        cache.mkdir()
        spec = dict(name="notes", artifact="notes", port=43181, domains=["notes.example.org"])

        def release(domains):
            app, = self.read(spec | {"domains": domains})
            return build_app(self.root, cache, None, app)

        first = release(spec["domains"])
        self.assertEqual(first["digest"], release(spec["domains"])["digest"])
        changed = release(["notes.example.org", "notebook.example.net"])
        self.assertNotEqual(first["digest"], changed["digest"])
        path = Path(changed["bundle"])
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), changed["digest"])
        with tarfile.open(path) as tar:
            self.assertEqual(set(tar.getnames()), {"dist", "dist/server.js", "input", "input/seed.json", "env.json"})
            env = json.load(tar.extractfile("env.json"))
            self.assertEqual(env["PUBLIC_ORIGINS"], "https://notes.example.org,https://notebook.example.net")
            self.assertEqual(env["PUBLIC_ORIGIN"], "https://notes.example.org")
            self.assertEqual(env["PORT"], "43181")
            self.assertNotIn("BACKPLANE_API_KEY", env)
        (site / "dist/leak").symlink_to(site / ".env")
        with self.assertRaises(ValueError):
            release(spec["domains"])

    def test_publication_replaces_files_and_release_pointers_atomically(self):
        previous, candidate = self.root / "old", self.root / "new"
        previous.mkdir()
        candidate.mkdir()
        current = self.root / "current"
        appctl.pointer(current, previous)
        self.assertEqual(current.resolve(), previous)
        appctl.pointer(current, candidate)
        self.assertEqual(current.resolve(), candidate)
        self.assertTrue(previous.is_dir())
        state = self.root / "active.json"
        public.write(state, b"old generation")
        with state.open("rb") as old_reader:
            public.write(state, b"new generation")
            self.assertEqual(old_reader.read(), b"old generation")
        self.assertEqual(state.read_bytes(), b"new generation")
        self.assertEqual(stat.S_IMODE(state.stat().st_mode), 0o600)



class Firewall(unittest.TestCase):
    def test_empty_source_cidrs_allow_every_address(self):
        # Operator decision 2026-12-03: an empty SSH_CIDRS opens SSH to every IPv4 address.
        self.assertEqual(cidrs(""), ["0.0.0.0/0"])
        self.assertEqual(cidrs("0.0.0.0/0"), ["0.0.0.0/0"])
        self.assertEqual(cidrs(" 203.0.113.7/32, 10.0.0.0/8"), ["203.0.113.7/32", "10.0.0.0/8"])
        for bad in ("203.0.113.7/24", "fe80::/64", "not-a-cidr"):
            with self.assertRaises(ValueError):
                cidrs(bad)




class Admin(unittest.TestCase):
    def test_every_word_reaches_the_vm_as_typed(self):
        args = ["member", "create", "o'brien@example.org", "ob", "Ada; rm -rf / $(id)"]
        line = admin_command("linear-clone", args)
        self.assertEqual(shlex.split(line)[-7:], ["admin", "linear-clone", *args])
        self.assertIn("EnvironmentFile=/etc/backplane-apps/linear-clone.bot", shlex.split(line))

    def test_an_invalid_app_name_is_refused(self):
        for bad in ("../etc", "a b", "Linear", "", "-x"):
            with self.assertRaises(ValueError):
                admin_command(bad, ["member", "list"])

class Members(unittest.TestCase):
    def test_every_word_reaches_the_vm_as_typed_as_the_daemons_user_with_its_key(self):
        args = ["create", "o'brien@example.org", "--scopes", "app:notes,app:x; rm -rf / $(id)"]
        words = shlex.split(members_command(args))
        self.assertEqual(words[-6:], ["/usr/local/sbin/backplane-manage", "members", *args])
        for setting in ("User=backplane", "EnvironmentFile=/etc/backplane/app.env", "Environment=PORT=43127"):
            self.assertIn(setting, words)

if __name__ == "__main__":
    unittest.main()
