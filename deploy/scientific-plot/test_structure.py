import io
import math
import unittest

from PIL import Image
from pydantic import ValidationError

from structure import MoleculeSpec, ProteinSpec, render_molecule, render_protein


def demo_coords():
    for index in range(14):
        theta = math.radians(index * 100)
        yield (2.3 * math.cos(theta), 2.3 * math.sin(theta), index * 1.5)


def demo_pdb():
    atoms = [
        f"ATOM  {i:5d}  CA  ALA A{i:4d}    {x:8.3f}{y:8.3f}{z:8.3f}{1.0:6.2f}{20.0:6.2f}           C  "
        for i, (x, y, z) in enumerate(demo_coords(), start=1)
    ]
    return "\n".join([*atoms, "END", ""])


def demo_mmcif():
    fields = [
        "group_PDB", "id", "type_symbol", "label_atom_id", "label_alt_id", "label_comp_id", "label_asym_id",
        "label_seq_id", "pdbx_PDB_ins_code", "Cartn_x", "Cartn_y", "Cartn_z", "occupancy", "B_iso_or_equiv",
        "auth_seq_id", "auth_asym_id", "pdbx_PDB_model_num",
    ]
    atoms = [
        f"ATOM {i} C CA . ALA A {i} ? {x:.3f} {y:.3f} {z:.3f} 1.0 20.0 {i} A 1"
        for i, (x, y, z) in enumerate(demo_coords(), start=1)
    ]
    return "\n".join(["data_test", "loop_", *(f"_atom_site.{field}" for field in fields), *atoms, "#", ""])


class StructureTests(unittest.TestCase):
    def test_draws_stereochemical_molecule_as_png_and_svg(self):
        spec = MoleculeSpec(smiles="C[C@H](O)C(=O)O")
        png = render_molecule(spec)
        with Image.open(io.BytesIO(png)) as image:
            self.assertEqual(image.size, (spec.width, spec.height))
        self.assertIn(b"<svg", render_molecule(spec, "svg"))

    def test_draws_reaction_with_explicit_mechanism_overlay(self):
        spec = MoleculeSpec(
            kind="reaction", smiles="[NH3:1].[CH3:2][Br:3]>>[CH3:2][NH3+:1].[Br-:3]",
            arrows=[{"start": (0.18, 0.32), "control": (0.26, 0.11), "end": (0.31, 0.43)}],
        )
        plain = spec.model_copy(update={"arrows": []})
        rendered = render_molecule(spec, "svg")
        self.assertNotEqual(rendered, render_molecule(plain, "svg"))
        self.assertIn(b"#AF1928", rendered.upper())
        self.assertTrue(render_molecule(spec).startswith(b"\x89PNG"))

    def test_rejects_invalid_chemical_inputs(self):
        with self.assertRaises(ValueError):
            render_molecule(MoleculeSpec(smiles="malformed"))
        with self.assertRaises(ValueError):
            render_molecule(MoleculeSpec(kind="reaction", smiles="CC"))
        with self.assertRaises(ValidationError):
            MoleculeSpec(smiles="CC", arrows=[{"start": (0, 0), "control": (0.5, 0), "end": (1, 1)}])
        with self.assertRaises(ValidationError):
            MoleculeSpec(smiles="CC", kind="reaction", arrows=[{"start": (-0.1, 0), "control": (0.5, 0), "end": (1, 1)}])

    def test_draws_pdb_coordinates_and_exports_all_formats(self):
        spec = ProteinSpec(coordinates=demo_pdb(), chain="A", title="Model helix")
        png = render_protein(spec)
        with Image.open(io.BytesIO(png)) as image:
            self.assertEqual(image.size, (1080, 810))
        self.assertIn(b"Model helix", render_protein(spec, "svg"))
        self.assertTrue(render_protein(spec, "pdf").startswith(b"%PDF-"))

    def test_draws_mmcif_coordinates(self):
        spec = ProteinSpec(coordinates=demo_mmcif(), input_format="mmcif", chain="A")
        self.assertTrue(render_protein(spec).startswith(b"\x89PNG"))

    def test_rejects_missing_chain_and_invalid_coordinates(self):
        with self.assertRaisesRegex(ValueError, "chain is absent"):
            render_protein(ProteinSpec(coordinates=demo_pdb(), chain="Z"))
        with self.assertRaises(ValueError):
            render_protein(ProteinSpec(coordinates="not a structure file"))
