import unittest

from phonon_text import spoken


class SpokenText(unittest.TestCase):
    def test_says_what_a_person_would_say(self):
        for written, said in {
            "PR #635 merged on 12/23.": "PR 635 merged on December 23rd.",
            "Needed by 12/23.": "Needed by December 23rd.",
            "Shipped 12/3/26.": "Shipped December 3rd, 2026.",
            "It ships on Dec 24, 2026.": "It ships on December 24, 2026.",
            "Sept. 2 is free.": "September 2 is free.",
            "Three are left; twenty-three done.": "3 are left; twenty-three done.",
            "Commit bc3e82216 is live.": "Commit B C 3 E is live.",
            "**Done.** See [the board](https://x.test/a).": "Done. See the board.",
            "- One\n- Two": "One Two",
            "3x faster, 1.5x at peak.": "3 times faster, 1.5 times at peak.",
            "All clear 🎉": "All clear",
        }.items():
            self.assertEqual(spoken(written), said)

    def test_leaves_ordinary_text_alone(self):
        for text in (
            "About 3/4 of it is done, 24/7.",
            "It grew by 3/4, so allow for 1/2 cup.",
            "He may decide in a second.",
            "It cost $1,250, or 98.5% of plan.",
            "The defaced facade was effaced.",
            "Invoice 1234567 is paid.",
            "It is 1440x900 on that screen.",
        ):
            self.assertEqual(spoken(text), text)


if __name__ == "__main__":
    unittest.main()
