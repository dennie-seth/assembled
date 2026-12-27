"""Client tests must not share a fixed localhost port, or they fail when run side by side."""
import collections
import pathlib
import re
import unittest

TESTS = pathlib.Path(__file__).resolve().parent


# A port is a 4-5 digit number either assigned to a *_PORT constant (typed or
# untyped, any spacing) or written after a loopback host in a URL.
PORT = re.compile(
    r"(?:_PORT\s*(?::\s*int\s*=|:=|=)\s*|(?:127\.0\.0\.1|localhost):)(\d{4,5})\b"
)


def find_ports(text):
    """Return every port the text declares, as strings, in order of appearance."""
    return PORT.findall(text)


def shared_ports(texts_by_name):
    """Map each port used by two or more files to the sorted names of those files."""
    users = collections.defaultdict(set)
    for name, text in texts_by_name.items():
        for port in find_ports(text):
            users[port].add(name)
    return {port: sorted(names) for port, names in users.items() if len(names) > 1}


class FindPortsTest(unittest.TestCase):
    def test_each_declaration_form_is_found(self):
        forms = [
            "const A_PORT: int = 19001",
            "const A_PORT := 19001",
            "const A_PORT = 19001",
            "const A_PORT:int=19001",
            'var u = "http://127.0.0.1:19001/"',
            'var u = "http://localhost:19001/"',
        ]
        for form in forms:
            with self.subTest(form=form):
                self.assertEqual(find_ports(form), ["19001"])

    def test_other_numbers_are_not_ports(self):
        self.assertEqual(find_ports("seq.tick(99999.0)"), [])
        self.assertEqual(find_ports("# waits 12345 ms for the reply"), [])


class SharedPortsTest(unittest.TestCase):
    def test_shared_port_is_reported_across_forms(self):
        shared = shared_ports({
            "test_a.gd": "const A_PORT: int = 19001",
            "test_b.gd": "const B_PORT := 19001",
        })
        self.assertEqual(shared, {"19001": ["test_a.gd", "test_b.gd"]})

    def test_same_port_twice_in_one_file_is_allowed(self):
        text = 'const A_PORT := 19001\nvar u = "http://localhost:19001/"'
        self.assertEqual(shared_ports({"test_a.gd": text}), {})


class RealTestsTest(unittest.TestCase):
    def test_no_port_is_used_by_two_test_files(self):
        texts = {p.name: p.read_text(encoding="utf-8") for p in sorted(TESTS.glob("*.gd"))}
        self.assertTrue(
            any(find_ports(t) for t in texts.values()),
            "found no ports; the pattern no longer matches the tests",
        )
        self.assertEqual(shared_ports(texts), {})


if __name__ == "__main__":
    unittest.main()
