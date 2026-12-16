import unittest
from xml.etree import ElementTree

from pydantic import TypeAdapter, ValidationError

from diagram import DiagramSpec, render_diagram


DIAGRAM = TypeAdapter(DiagramSpec)


class DiagramTests(unittest.TestCase):
    def test_network_renders_each_layer_and_exports(self):
        sizes = [6, 8, 12, 16, 4]
        spec = DIAGRAM.validate_python({
            "kind": "network",
            "layers": [{"label": f"Layer {index}", "size": size}
                       for index, size in enumerate(sizes)],
        })
        drawing = ElementTree.fromstring(render_diagram(spec, "svg"))
        for index, size in enumerate(sizes):
            layer = next(element for element in drawing.iter()
                         if element.get("id") == f"network-layer-{index}")
            self.assertEqual(sum(element.tag.endswith("}use") for element in layer.iter()), size)
        self.assertTrue(render_diagram(spec).startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertTrue(render_diagram(spec, "pdf").startswith(b"%PDF-"))

    def test_workflow_renders_directed_edges_and_safe_text(self):
        spec = DIAGRAM.validate_python({
            "kind": "workflow",
            "nodes": [
                {"id": "input", "label": "Input <raw>", "column": 0, "row": 0},
                {"id": "noise", "label": "Noisy image", "column": 1, "row": 0},
            ],
            "edges": [
                {"source": "input", "target": "noise", "label": "Add noise"},
                {"source": "noise", "target": "input", "label": "Denoise"},
            ],
        })
        drawing = render_diagram(spec, "svg")
        self.assertIn(b'id="workflow-node-input"', drawing)
        self.assertIn(b'id="workflow-edge-0"', drawing)
        self.assertIn(b'id="workflow-edge-1"', drawing)
        self.assertIn(b"Input &lt;raw&gt;", drawing)
        self.assertIn(b"Denoise", drawing)

    def test_workflow_rejects_invalid_topology_and_unexpected_fields(self):
        node = {"id": "node", "label": "Step", "column": 0, "row": 0}
        wrong_edge = {"source": "node", "target": "absent"}
        repeated_id = {**node, "column": 1}
        repeated_position = {**node, "id": "other"}
        cases = [
            {"nodes": [node], "edges": [wrong_edge]},
            {"nodes": [node, repeated_id]},
            {"nodes": [node, repeated_position]},
            {"nodes": [node], "svg": "<script>"},
        ]
        for case in cases:
            with self.subTest(case=case), self.assertRaises(ValidationError):
                DIAGRAM.validate_python({"kind": "workflow", **case})

    def test_network_rejects_excessive_connections(self):
        with self.assertRaisesRegex(ValidationError, "2,500"):
            DIAGRAM.validate_python({"kind": "network", "layers": [
                {"label": "Dense", "size": 32},
            ] * 4})


if __name__ == "__main__":
    unittest.main()
