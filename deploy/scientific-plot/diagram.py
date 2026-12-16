import io
from itertools import pairwise, product
from textwrap import fill
from typing import Annotated, Literal, Self

from matplotlib import rc_context
from matplotlib.axes import Axes
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.collections import LineCollection
from matplotlib.colors import to_rgb
from matplotlib.figure import Figure
from matplotlib.patches import FancyArrowPatch, FancyBboxPatch
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from render import Format, PALETTE, RENDER_LOCK, figure_style


Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]
NodeId = Annotated[str, StringConstraints(min_length=1, max_length=32, pattern=r"^[A-Za-z0-9_-]+$")]
INK = "#24354B"


class NetworkLayer(BaseModel):
    model_config = ConfigDict(extra="forbid")

    label: Label
    size: int = Field(ge=1, le=32, strict=True)


class NetworkSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["network"]
    layers: list[NetworkLayer] = Field(min_length=2, max_length=10)
    title: Title | None = None
    dpi: int = Field(default=150, ge=72, le=240)

    @model_validator(mode="after")
    def bound_connections(self) -> Self:
        if sum(left.size * right.size for left, right in pairwise(self.layers)) > 2500:
            raise ValueError("A network can contain at most 2,500 connections.")
        return self


class WorkflowNode(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: NodeId
    label: Label
    column: int = Field(ge=0, le=7, strict=True)
    row: int = Field(ge=0, le=5, strict=True)


class WorkflowEdge(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: NodeId
    target: NodeId
    label: Label | None = None


class WorkflowSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["workflow"]
    nodes: list[WorkflowNode] = Field(min_length=1, max_length=24)
    edges: list[WorkflowEdge] = Field(default_factory=list, max_length=72)
    title: Title | None = None
    dpi: int = Field(default=150, ge=72, le=240)

    @model_validator(mode="after")
    def validate_graph(self) -> Self:
        ids = {node.id for node in self.nodes}
        positions = {(node.column, node.row) for node in self.nodes}
        if len(ids) != len(self.nodes):
            raise ValueError("Workflow node IDs must be unique.")
        if len(positions) != len(self.nodes):
            raise ValueError("Workflow nodes must occupy distinct grid positions.")
        pairs = set()
        for edge in self.edges:
            if edge.source not in ids or edge.target not in ids:
                raise ValueError("Every edge must reference existing workflow nodes.")
            if edge.source == edge.target:
                raise ValueError("A workflow edge must connect two distinct nodes.")
            if (edge.source, edge.target) in pairs:
                raise ValueError("Duplicate directed workflow edges are not supported.")
            pairs.add((edge.source, edge.target))
        return self


DiagramSpec = Annotated[NetworkSpec | WorkflowSpec, Field(discriminator="kind")]


def tint(color: str) -> tuple[float, ...]:
    return tuple(0.85 + 0.15 * channel for channel in to_rgb(color))


def draw_network(axis: Axes, spec: NetworkSpec) -> None:
    tallest = max(layer.size for layer in spec.layers)
    radius = max(2.4, (tallest - 1) / 2)
    coordinates = [
        [(column, (layer.size - 1) / 2 - row) for row in range(layer.size)]
        for column, layer in enumerate(spec.layers)
    ]
    edges = [edge for left, right in pairwise(coordinates) for edge in product(left, right)]
    axis.add_collection(LineCollection(edges, colors="#70879E", linewidths=0.55, alpha=0.25, zorder=1))
    marker_size = 90 if tallest <= 16 else 42
    for column, (layer, positions) in enumerate(zip(spec.layers, coordinates)):
        color = PALETTE[column % len(PALETTE)]
        xs, ys = zip(*positions)
        axis.scatter(xs, ys, s=marker_size, facecolors=[tint(color)], edgecolors=color,
                     linewidths=0.9, zorder=2, gid=f"network-layer-{column}")
        axis.text(column, -radius - 0.85, f"{fill(layer.label, width=15)}\n({layer.size})",
                  color=INK, fontsize=9, ha="center", va="top")
    axis.set_xlim(-0.6, len(spec.layers) - 0.4)
    axis.set_ylim(-radius - 3.1, radius + 0.8)


def draw_workflow(axis: Axes, spec: WorkflowSpec) -> None:
    boxes = {}
    positions = {}
    for node in spec.nodes:
        x, y = node.column * 1.7, -node.row * 1.25
        color = PALETTE[node.column % len(PALETTE)]
        box = FancyBboxPatch((x - 0.46, y - 0.33), 0.92, 0.66,
                             boxstyle="round,pad=0.018,rounding_size=0.07",
                             ec=color, fc=tint(color), lw=1.15, zorder=2,
                             gid=f"workflow-node-{node.id}")
        axis.add_patch(box)
        axis.text(x, y, fill(node.label, width=14), color=INK, fontsize=8.5,
                  ha="center", va="center", zorder=3)
        boxes[node.id] = box
        positions[node.id] = (x, y)

    pairs = {(edge.source, edge.target) for edge in spec.edges}
    for index, edge in enumerate(spec.edges):
        start, end = positions[edge.source], positions[edge.target]
        reciprocal = (edge.target, edge.source) in pairs
        curve = 0.27 if reciprocal else 0.0
        axis.add_patch(FancyArrowPatch(
            start, end, patchA=boxes[edge.source], patchB=boxes[edge.target],
            connectionstyle=f"arc3,rad={curve}", arrowstyle="-|>",
            shrinkA=3, shrinkB=3, mutation_scale=12,
            lw=1.0, color="#566E87", zorder=1, gid=f"workflow-edge-{index}",
        ))
        if edge.label:
            dx, dy = end[0] - start[0], end[1] - start[1]
            x = (start[0] + end[0]) / 2 + curve * dy / 2
            y = (start[1] + end[1]) / 2 - curve * dx / 2
            axis.annotate(fill(edge.label, width=14), (x, y), xytext=(0, 6),
                          textcoords="offset points", color=INK, fontsize=7.5,
                          ha="center", va="bottom", zorder=4,
                          bbox={"facecolor": "white", "edgecolor": "none", "pad": 1})
    xs, ys = zip(*positions.values())
    axis.set_xlim(min(xs) - 0.65, max(xs) + 0.65)
    axis.set_ylim(min(ys) - 0.58, max(ys) + 0.58)


def render_diagram(spec: DiagramSpec, output_format: Format = "png") -> bytes:
    if isinstance(spec, NetworkSpec):
        width = max(5.0, len(spec.layers) * 1.6)
        height = max(3.25, max(layer.size for layer in spec.layers) * 0.235 + 1.2)
    else:
        columns = [node.column for node in spec.nodes]
        rows = [node.row for node in spec.nodes]
        width = min(18.0, max(3.5, (max(columns) - min(columns) + 1) * 2.6))
        height = max(2.1, (max(rows) - min(rows) + 1) * 1.45 + 0.5)

    title = fill(spec.title, width=max(24, int(width * 9))) if spec.title else None
    title_space = 0.36 + 0.2 * title.count("\n") if title else 0.12
    height += title_space

    with RENDER_LOCK, rc_context(figure_style()), io.BytesIO() as buffer:
        figure = Figure(figsize=(width, height), facecolor="white")
        FigureCanvasAgg(figure)
        figure.subplots_adjust(left=0.03, right=0.97, bottom=0.05, top=1 - title_space / height)
        try:
            axis = figure.subplots()
            axis.set_axis_off()
            if isinstance(spec, NetworkSpec):
                draw_network(axis, spec)
            else:
                draw_workflow(axis, spec)
            if title:
                figure.text(0.04, 1 - 0.12 / height, title,
                            ha="left", va="top", color=INK, fontsize=12, weight="bold")
            figure.savefig(buffer, format=output_format, dpi=spec.dpi)
        finally:
            figure.clear()
        return buffer.getvalue()
