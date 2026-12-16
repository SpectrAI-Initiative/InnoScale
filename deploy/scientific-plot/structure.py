import io
from typing import Annotated, Literal, Self

import numpy as np
from Bio.PDB import FastMMCIFParser, PDBParser, is_aa
from Bio.PDB.PDBExceptions import PDBConstructionException
from matplotlib import rc_context
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.figure import Figure
from mpl_toolkits.mplot3d.art3d import Poly3DCollection
from pydantic import BaseModel, ConfigDict, Field, model_validator
from rdkit import Chem, rdBase
from rdkit.Chem import rdChemReactions
from rdkit.Chem.Draw import rdMolDraw2D
from rdkit.Geometry import Point2D

from render import RENDER_LOCK, figure_style


MoleculeFormat = Literal["png", "svg"]
ProteinFormat = Literal["png", "svg", "pdf"]
Normalized = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
CanvasPoint = tuple[Normalized, Normalized]
MAX_RESIDUES = 2400
CHAIN_COLORS = ("#0a7180", "#b9523e", "#457ab0", "#9469a6", "#b47b15", "#3e9264")


class MechanismArrow(BaseModel):
    """Electron movement specified on the drawing canvas, with y increasing downwards."""

    model_config = ConfigDict(extra="forbid")

    start: CanvasPoint
    control: CanvasPoint
    end: CanvasPoint

    @model_validator(mode="after")
    def check_endpoints(self) -> Self:
        if self.start == self.end or self.control == self.end:
            raise ValueError("Provide distinct arrow endpoints and a control point different from the tip.")
        return self


class MoleculeSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["molecule", "reaction"] = "molecule"
    smiles: str = Field(min_length=1, max_length=1800)
    arrows: list[MechanismArrow] = Field(default_factory=list, max_length=12)
    width: int = Field(default=840, ge=240, le=1600)
    height: int = Field(default=440, ge=180, le=1200)

    @model_validator(mode="after")
    def check_kind(self) -> Self:
        if self.kind == "molecule" and self.arrows:
            raise ValueError("Mechanism arrows require kind='reaction'.")
        if any(char.isspace() for char in self.smiles):
            raise ValueError("Provide a SMILES string without names or whitespace.")
        return self


class ProteinSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    coordinates: str = Field(min_length=1, max_length=400_000, description="Inline PDB or mmCIF file contents.")
    input_format: Literal["pdb", "mmcif"] = "pdb"
    chain: str | None = Field(default=None, min_length=1, max_length=12, description="Author's chain ID.")
    title: str | None = Field(default=None, min_length=1, max_length=100)
    elevation: float = Field(default=22, ge=-90, le=90)
    azimuth: float = Field(default=-55, ge=-180, le=180)


def draw_arrow(drawer: rdMolDraw2D.MolDraw2D, spec: MoleculeSpec, arrow: MechanismArrow) -> None:
    canvas = np.array([spec.width, spec.height])
    start = np.array(arrow.start) * canvas
    control = np.array(arrow.control) * canvas
    end = np.array(arrow.end) * canvas
    t = np.linspace(0, 1, 31)[:, None]
    curve = (1 - t) ** 2 * start + 2 * (1 - t) * t * control + t ** 2 * end
    # The final arrow segment is sized in pixels, independently of canvas size.
    distances = np.linalg.norm(curve - end, axis=1)
    head_start = int(np.argmin(np.abs(distances[:-1] - 13)))
    points = [Point2D(float(x), float(y)) for x, y in curve]
    color = (0.69, 0.10, 0.16)
    drawer.SetColour(color)
    for left, right in zip(points[:head_start], points[1:head_start + 1]):
        drawer.DrawLine(left, right, rawCoords=True)
    drawer.DrawArrow(points[head_start], points[-1], True, 0.7, 0.42, color, True)


def render_molecule(spec: MoleculeSpec, output_format: MoleculeFormat = "png") -> bytes:
    drawer_class = rdMolDraw2D.MolDraw2DSVG if output_format == "svg" else rdMolDraw2D.MolDraw2DCairo
    with RENDER_LOCK, rdBase.BlockLogs():
        try:
            drawer = drawer_class(spec.width, spec.height)
            drawer.drawOptions().addStereoAnnotation = True
            if spec.kind == "molecule":
                params = Chem.SmilesParserParams()
                params.allowCXSMILES = False
                params.parseName = False
                mol = Chem.MolFromSmiles(spec.smiles, params)
                if mol is None or not 1 <= mol.GetNumAtoms() <= 256:
                    raise ValueError("Supply a valid molecular SMILES with at most 256 atoms.")
                drawer.DrawMolecule(mol)
            else:
                fields = spec.smiles.split(">")
                if len(fields) != 3 or not fields[0] or not fields[2]:
                    raise ValueError("Use reaction SMILES such as reactants>>products.")
                reaction = rdChemReactions.ReactionFromSmarts(spec.smiles, useSmiles=True)
                if reaction is None:
                    raise ValueError("Supply valid reaction SMILES.")
                molecules = (*reaction.GetReactants(), *reaction.GetAgents(), *reaction.GetProducts())
                if len(molecules) > 10 or sum(mol.GetNumAtoms() for mol in molecules) > 256:
                    raise ValueError("Reactions can contain at most 10 molecules and 256 total atoms.")
                for mol in molecules:
                    Chem.SanitizeMol(mol)
                drawer.DrawReaction(reaction)
            for arrow in spec.arrows:
                draw_arrow(drawer, spec, arrow)
            drawer.FinishDrawing()
            image = drawer.GetDrawingText()
        except RuntimeError as exc:
            raise ValueError("RDKit could not draw the supplied chemical structure.") from exc
    return image.encode("utf-8") if isinstance(image, str) else image


def read_protein(spec: ProteinSpec) -> list[tuple[int, np.ndarray]]:
    parser = PDBParser(PERMISSIVE=False, QUIET=True) if spec.input_format == "pdb" else FastMMCIFParser(QUIET=True)
    try:
        structure = parser.get_structure("protein", io.StringIO(spec.coordinates))
        model = next(structure.get_models())
    except (PDBConstructionException, KeyError, IndexError, TypeError, ValueError, StopIteration) as exc:
        raise ValueError(f"Supply a valid inline {spec.input_format} structure with residue coordinates.") from exc

    chains = [chain for chain in model if spec.chain is None or chain.id == spec.chain]
    if not chains:
        raise ValueError("The requested chain is absent in the first model.")
    segments: list[tuple[int, np.ndarray]] = []
    residue_count = 0
    for index, chain in enumerate(chains):
        segment: list[np.ndarray] = []
        for residue in chain:
            if not is_aa(residue):
                continue
            if "CA" not in residue:
                if len(segment) >= 2:
                    segments.append((index, np.array(segment)))
                segment = []
                continue
            point = residue["CA"].coord.astype(float)
            if not np.isfinite(point).all() or np.max(np.abs(point)) > 10_000:
                raise ValueError("Protein coordinates must be finite and within ±10,000 Å.")
            if segment and not 0.1 < np.linalg.norm(point - segment[-1]) < 5.0:
                if len(segment) >= 2:
                    segments.append((index, np.array(segment)))
                segment = []
            segment.append(point)
            residue_count += 1
            if residue_count > MAX_RESIDUES:
                raise ValueError(f"Use a protein with at most {MAX_RESIDUES} C-alpha atoms.")
        if len(segment) >= 2:
            segments.append((index, np.array(segment)))
    if not segments:
        raise ValueError("The protein needs at least two consecutive C-alpha coordinates.")
    return segments


def smooth_backbone(points: np.ndarray) -> np.ndarray:
    # Catmull–Rom interpolation passes through each supplied C-alpha coordinate.
    padded = np.pad(points, ((1, 1), (0, 0)), mode="edge")
    previous, start, end, following = (padded[i:i + len(points) - 1, None, :] for i in range(4))
    t = np.arange(6)[None, :, None] / 6
    smooth = 0.5 * (
        2 * start + (-previous + end) * t
        + (2 * previous - 5 * start + 4 * end - following) * t ** 2
        + (-previous + 3 * start - 3 * end + following) * t ** 3
    )
    return np.vstack((smooth.reshape(-1, 3), points[-1]))


def ribbon_faces(points: np.ndarray) -> np.ndarray:
    tangents = np.gradient(points, axis=0)
    directions = np.eye(3)
    sides = []
    side = directions[2]
    for tangent in tangents:
        length = np.linalg.norm(tangent)
        if length > 1e-8:
            tangent = tangent / length
            projected = side - np.dot(side, tangent) * tangent
            if np.linalg.norm(projected) < 1e-6:
                seed = directions[np.argmin(np.abs(tangent))]
                projected = seed - np.dot(seed, tangent) * tangent
            side = projected / np.linalg.norm(projected)
        sides.append(side)
    offsets = np.array(sides) * 0.72
    left, right = points - offsets, points + offsets
    return np.stack((left[:-1], right[:-1], right[1:], left[1:]), axis=1)


def render_protein(spec: ProteinSpec, output_format: ProteinFormat = "png") -> bytes:
    segments = read_protein(spec)
    with RENDER_LOCK, rc_context(figure_style()), io.BytesIO() as buffer:
        figure = Figure(figsize=(6, 4.5), layout="constrained")
        FigureCanvasAgg(figure)
        try:
            axis = figure.add_subplot(projection="3d")
            shapes = []
            for chain, points in segments:
                faces = ribbon_faces(smooth_backbone(points))
                shapes.append(faces.reshape(-1, 3))
                axis.add_collection3d(Poly3DCollection(
                    faces, facecolors=CHAIN_COLORS[chain % len(CHAIN_COLORS)], shade=True,
                ))
            coordinates = np.concatenate(shapes)
            minimum, maximum = coordinates.min(axis=0), coordinates.max(axis=0)
            center = (minimum + maximum) / 2
            half = max(float(np.max(maximum - minimum)) * 0.57, 2)
            axis.set(xlim=(center[0] - half, center[0] + half), ylim=(center[1] - half, center[1] + half),
                     zlim=(center[2] - half, center[2] + half))
            axis.set_box_aspect((1, 1, 1))
            axis.set_proj_type("ortho")
            axis.view_init(spec.elevation, spec.azimuth)
            axis.set_axis_off()
            axis.set_title(spec.title or "Protein C-alpha backbone", loc="left", fontweight="bold")
            figure.savefig(buffer, format=output_format, dpi=180)
        finally:
            figure.clear()
        return buffer.getvalue()
