import csv
import unittest
from pathlib import Path

from pydantic import ValidationError

from render import MAX_ROWS, PlotRequest, render


SAMPLE = Path(__file__).with_name("sample-request.json")


def numeric_plot(csv_data: str, **spec: object) -> PlotRequest:
    return PlotRequest.model_validate({"csv_data": csv_data, "spec": {"x": "time", "y": "value", **spec}})


class PlotRenderTests(unittest.TestCase):
    def test_boxplot_exports_distinct_formats(self) -> None:
        plot = PlotRequest.model_validate_json(SAMPLE.read_bytes())
        self.assertTrue(render(plot, "png").startswith(b"\x89PNG\r\n\x1a\n"))
        svg = render(plot, "svg")
        self.assertIn(b"<svg", svg)
        self.assertIn(b"<text", svg)
        self.assertIn(b"Treatment", svg)
        self.assertTrue(render(plot, "pdf").startswith(b"%PDF-"))

    def test_numeric_plots_preserve_grouping_and_explicit_errors(self) -> None:
        data = "time,value,series,err\n3,4,A,0.1\n1,2,A,0\n2,5,B,0.3\n"
        for kind in ("line", "scatter"):
            with self.subTest(kind=kind):
                plot = numeric_plot(data, kind=kind, group="series", yerr="err", error_label="SD")
                self.assertIn(b"Error bars: SD", render(plot, "svg"))

    def test_requires_data_and_rejects_invalid_series(self) -> None:
        for data, error in (
            ("time,value\n", "at least one"),
            ("time,result\n1,2\n", "Missing CSV columns"),
            ("time,value\n1,NaN\n", "needs a finite number"),
            ("time,value\n1,2,3\n", "wrong number of columns"),
            ("time,value\n" + "1,2\n" * (MAX_ROWS + 1), "data rows"),
        ):
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                render(numeric_plot(data), "png")
        with self.assertRaises(csv.Error):
            render(numeric_plot('time,value\n1,"2\n'), "png")

    def test_rejects_unsupported_parameters(self) -> None:
        for spec in ({"kind": "box", "group": "condition"}, {"yerr": "value"}, {"output_path": "figure.png"}):
            with self.subTest(spec=spec), self.assertRaises(ValidationError):
                numeric_plot("time,value\n1,2\n", **spec)

    def test_rejects_negative_errors(self) -> None:
        plot = numeric_plot("time,value,err\n1,2,-0.3\n", yerr="err", error_label="SD")
        with self.assertRaisesRegex(ValueError, "nonnegative"):
            render(plot, "png")

    def test_rejects_too_many_boxplot_groups(self) -> None:
        data = "time,value\n" + "\n".join(f"group-{index},1" for index in range(7))
        with self.assertRaisesRegex(ValueError, "groups are supported"):
            render(numeric_plot(data, kind="box"), "png")


if __name__ == "__main__":
    unittest.main()
