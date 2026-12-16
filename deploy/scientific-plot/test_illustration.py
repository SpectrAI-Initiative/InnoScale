import unittest

from matplotlib.font_manager import fontManager
from pydantic import ValidationError

from illustration import CJK_FONTS, IllustrationSpec, render_illustration


class IllustrationTests(unittest.TestCase):
    def test_all_subjects_have_editable_svg_labels(self):
        terms = {
            "dna": ("DNA double helix", "A–T pair", "C–G pair"),
            "brain": ("Frontal lobe", "Occipital lobe", "Cerebellum"),
            "heart": ("Vena cava", "Pulmonary artery", "Pulmonary veins", "Aorta"),
            "animal_cell": ("Nuclear", "Golgi apparatus", "Lysosome"),
            "mitochondrion": ("Outer membrane", "Inner membrane", "Cristae"),
        }
        for subject, expected in terms.items():
            with self.subTest(subject=subject):
                svg = render_illustration(IllustrationSpec(subject=subject), "svg").decode()
                self.assertIn("<text", svg)
                for label in expected:
                    self.assertIn(label, svg)

    def test_illustrations_export_png_and_pdf(self):
        spec = IllustrationSpec(subject="heart", title="My heart diagram", dpi=100)
        self.assertTrue(render_illustration(spec).startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertTrue(render_illustration(spec, "pdf").startswith(b"%PDF-"))

    def test_requires_known_subject_and_bounds_options(self):
        for bad_options in (
            {"subject": "kidney"},
            {"subject": "dna", "language": "de"},
            {"subject": "dna", "dpi": 1000},
            {"subject": "dna", "title": "x\ny"},
            {"subject": "heart", "filename": "diagram.svg"},
        ):
            with self.subTest(bad_options=bad_options), self.assertRaises(ValidationError):
                IllustrationSpec.model_validate(bad_options)

    def test_chinese_labels_when_font_available(self):
        if not {entry.name for entry in fontManager.ttflist}.intersection(CJK_FONTS):
            self.skipTest("CJK font is unavailable on this test host")
        spec = IllustrationSpec(subject="mitochondrion", language="zh")
        self.assertIn("线粒体嵴", render_illustration(spec, "svg").decode())
        self.assertTrue(render_illustration(spec, "pdf").startswith(b"%PDF-"))
