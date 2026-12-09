"""Run: python3 -m unittest discover -s python"""
import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from count import count_by_agent  # noqa: E402

FIXTURES = pathlib.Path(__file__).parent.parent / "fixtures"


class CountByAgentTest(unittest.TestCase):
    def test_matches_expected_fixture(self):
        rows = json.loads((FIXTURES / "messages.json").read_text())
        expected = json.loads((FIXTURES / "expected.json").read_text())
        got = count_by_agent(rows, expected["range"]["start"], expected["range"]["end"])
        self.assertEqual(got, expected["counts"])

    def test_empty(self):
        self.assertEqual(count_by_agent([]), [])


if __name__ == "__main__":
    unittest.main()
