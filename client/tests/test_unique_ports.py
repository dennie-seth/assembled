"""Client tests must not share a fixed localhost port, or they fail when run side by side."""
import collections
import pathlib
import re
import unittest

TESTS = pathlib.Path(__file__).resolve().parent
PORT = re.compile(r"(?:_PORT: int = |127\.0\.0\.1:)(\d{4,5})\b")


class UniquePortsTest(unittest.TestCase):
    def test_no_port_is_used_by_two_test_files(self):
        users = collections.defaultdict(set)
        for path in sorted(TESTS.glob("*.gd")):
            for port in PORT.findall(path.read_text(encoding="utf-8")):
                users[port].add(path.name)
        self.assertTrue(users, "found no ports; the pattern no longer matches the tests")
        shared = {port: sorted(names) for port, names in users.items() if len(names) > 1}
        self.assertEqual(shared, {})


if __name__ == "__main__":
    unittest.main()
