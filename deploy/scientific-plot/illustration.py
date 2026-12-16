from collections.abc import Sequence
from io import BytesIO
from typing import Literal
from unicodedata import east_asian_width

import numpy as np
from matplotlib import rc_context
from matplotlib.axes import Axes
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.figure import Figure
from matplotlib.font_manager import fontManager
from matplotlib.patches import Arc, Circle, Ellipse, FancyArrowPatch, PathPatch
from matplotlib.path import Path
from pydantic import BaseModel, ConfigDict, Field

from render import Format, RENDER_LOCK


Subject = Literal["dna", "brain", "heart", "animal_cell", "mitochondrion"]
Language = Literal["en", "zh"]
Point = tuple[float, float]
Text = tuple[str, str]

INK = "#233852"
LEADER = "#546b84"
CJK_FONTS = ("Noto Sans CJK SC", "Microsoft YaHei", "SimHei", "PingFang SC",
             "WenQuanYi Zen Hei", "Noto Sans CJK JP")
TITLES: dict[Subject, Text] = {
    "dna": ("DNA double helix", "DNA 双螺旋"),
    "brain": ("Brain lobes", "大脑分叶"),
    "heart": ("Blood flow through the heart", "心脏血流"),
    "animal_cell": ("Animal cell", "动物细胞"),
    "mitochondrion": ("Mitochondrion", "线粒体"),
}


class IllustrationSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subject: Subject = Field(description="Choose a labeled educational biology schematic.")
    language: Language = Field(default="en", description="Label language: en or zh.")
    title: str | None = Field(default=None, min_length=1, max_length=68, pattern=r"^[^\r\n]+$")
    dpi: int = Field(default=200, ge=72, le=600)


def translated(text: Text, language: Language) -> str:
    return text[1] if language == "zh" else text[0]


def region(
    axis: Axes, start: Point, bends: Sequence[Point], fill: str,
    edge: str = INK, width: float = 1.2, zorder: float = 2,
) -> None:
    vertices = [start, *bends, start]
    codes = [Path.MOVETO, *([Path.CURVE4] * len(bends)), Path.CLOSEPOLY]
    axis.add_patch(PathPatch(Path(vertices, codes), facecolor=fill, edgecolor=edge,
                             linewidth=width, zorder=zorder, joinstyle="round"))


def ellipse(
    axis: Axes, center: Point, size: Point, fill: str, edge: str, angle: float = 0, zorder: float = 2,
) -> None:
    axis.add_patch(Ellipse(center, *size, angle=angle, facecolor=fill, edgecolor=edge,
                           linewidth=1.35, zorder=zorder))


def dot(axis: Axes, center: Point, radius: float, color: str, zorder: float = 5) -> None:
    axis.add_patch(Circle(center, radius, color=color, linewidth=0, zorder=zorder))


def leader(axis: Axes, text: str, point: Point, alignment_point: Point) -> None:
    x, y = alignment_point
    label_on_left = x < point[0]
    tip = x + (0.12 if label_on_left else -0.12)
    bend = tip + (0.34 if label_on_left else -0.34)
    axis.plot([point[0], bend, tip], [point[1], y, y], color=LEADER,
              linewidth=0.8, zorder=8, solid_capstyle="round")
    dot(axis, point, 0.041, LEADER, zorder=9)
    axis.text(x, y, text, fontsize=9, va="center", color=INK,
              ha="right" if label_on_left else "left", zorder=9)


def annotate(axis: Axes, language: Language, entries: Sequence[tuple[Text, Point, Point]]) -> None:
    for names, point, position in entries:
        leader(axis, translated(names, language), point, position)


def draw_dna(axis: Axes, language: Language) -> None:
    # Complementary bases in an illustrative fragment, with front and back portions of each strand.
    bases = ("A", "G", "T", "C", "A", "T", "G", "C", "T", "A", "C", "G", "T")
    complement = {"A": "T", "T": "A", "G": "C", "C": "G"}
    base_colors = {"A": "#c65b60", "T": "#c65b60", "C": "#259079", "G": "#259079"}
    turns = np.linspace(0, 4 * np.pi, 401)
    for direction, back in ((1, "#9eb4d6"), (-1, "#9bbec8")):
        axis.plot(direction * np.cos(turns), -2.55 + 5.1 * turns / turns[-1],
                  color=back, lw=5.5, zorder=1, solid_capstyle="round")
    angles = (0, .88, 2.26, np.pi, 4.02, 5.40, 2 * np.pi, 7.16, 8.55, 3 * np.pi, 10.30, 11.69, 4 * np.pi)
    for angle, base in zip(angles, bases, strict=True):
        x = float(np.cos(angle))
        y = -2.55 + 5.1 * angle / (4 * np.pi)
        axis.plot([x, -x], [y, y], color=base_colors[base], lw=2, alpha=.85, zorder=2)
        for where, symbol in ((x * .67, base), (-x * .67, complement[base])):
            axis.text(where, y, symbol, ha="center", va="center", fontsize=7.2,
                      color=INK, zorder=4,
                      bbox={"boxstyle": "round,pad=0.17", "facecolor": "white", "edgecolor": "none"})
    elevation = -2.55 + 5.1 * turns / turns[-1]
    for direction, front in ((1, "#3d69ad"), (-1, "#267984")):
        visible = np.where(direction * np.sin(turns) >= 0, direction * np.cos(turns), np.nan)
        axis.plot(visible, elevation, color=front, lw=5.5, zorder=5, solid_capstyle="round")
    annotate(axis, language, (
        (("Sugar–phosphate\nbackbone", "糖–磷酸骨架"), (-.99, 1.275), (-2.15, 1.51)),
        (("A–T pair", "A–T 碱基对"), (.04, -1.63), (2.13, -1.47)),
        (("C–G pair", "C–G 碱基对"), (.07, .36), (2.13, .75)),
    ))


def draw_brain(axis: Axes, language: Language) -> None:
    # Left lateral view. Frontal/anterior is on the viewer's left.
    black = "#52617d"
    region(axis, (.38, -.36), [
        (.08, -.59), (.30, -1.23), (.62, -1.94),
        (.62, -2.03), (.90, -1.90), (.95, -1.73),
        (.72, -.95), (1.10, -.76), (1.29, -.35),
    ], "#e8b899", black)
    region(axis, (.61, -.43), [
        (.73, -.14), (1.89, .08), (2.30, -.37),
        (2.80, -.86), (2.27, -1.37), (1.74, -1.42),
        (1.30, -1.46), (.76, -1.31), (.62, -.95),
        (.51, -.75), (.48, -.59), (.61, -.43),
    ], "#e9bc9c", black)
    region(axis, (-2.73, .33), [
        (-2.94, 1.00), (-2.33, 2.04), (-1.75, 2.15),
        (-1.19, 2.51), (-.51, 2.65), (-.06, 2.47),
        (.27, 2.02), (-.59, 1.35), (-.51, .91),
        (-.63, .53), (-1.10, .49), (-1.42, .22),
        (-1.61, -.15), (-1.69, -.37), (-2.16, -.24),
        (-2.65, -.26), (-2.72, .02), (-2.73, .33),
    ], "#9bc2e4", black)
    region(axis, (-.06, 2.47), [
        (.57, 2.49), (1.38, 2.18), (1.67, 1.81),
        (1.86, 1.50), (1.42, .82), (1.35, .48),
        (1.06, .19), (.34, .49), (-.51, .91),
        (-.59, 1.35), (.27, 2.02), (-.06, 2.47),
    ], "#b8d6a5", black)
    region(axis, (1.67, 1.81), [
        (2.16, 1.74), (2.62, 1.22), (2.73, .67),
        (2.90, .00), (2.39, -.49), (2.02, -.53),
        (1.66, -.35), (1.61, .05), (1.35, .48),
        (1.42, .82), (1.86, 1.50), (1.67, 1.81),
    ], "#c8b2df", black)
    region(axis, (-1.42, .22), [
        (-1.10, .49), (-.63, .53), (-.51, .91),
        (.34, .49), (1.06, .19), (1.35, .48),
        (1.61, .05), (1.69, -.28), (1.47, -.61),
        (1.14, -.99), (.55, -.97), (.19, -.90),
        (-.09, -.94), (-.38, -1.03), (-.62, -.88),
        (-1.33, -.79), (-1.70, -.58), (-1.58, -.30),
        (-1.58, -.01), (-1.52, .08), (-1.42, .22),
    ], "#f0c978", black)
    folds: tuple[tuple[Point, Point, Point, Point], ...] = (
        ((-2.42,.41),(-2.19,1.15),(-1.60,.91),(-1.41,1.42)),
        ((-2.11,1.58),(-1.90,1.72),(-1.47,1.43),(-1.33,1.94)),
        ((-.91,2.16),(-.72,1.93),(-.92,1.47),(-1.21,1.24)),
        ((-.35,1.66),(.26,1.38),(.47,1.79),(.89,1.59)),
        ((.20,1.25),(.67,.87),(.76,1.33),(1.21,1.16)),
        ((1.97,1.37),(2.39,1.11),(1.98,.73),(2.42,.67)),
        ((1.78,.57),(2.31,.57),(2.08,.24),(2.43,.21)),
        ((-1.17,.08),(-.82,.48),(-.68,-.09),(-.09,.08)),
        ((-.97,-.31),(-.40,-.42),(-.31,-.21),(.07,-.53)),
        ((.17,-.17),(.52,-.52),(.79,-.35),(1.20,-.35)),
        ((1.37,-.87),(1.60,-1.03),(2.03,-.92),(2.21,-.80)),
        ((1.08,-1.08),(1.58,-1.33),(1.98,-1.17),(2.12,-1.04)),
    )
    for fold in folds:
        axis.add_patch(PathPatch(Path(fold, [Path.MOVETO, Path.CURVE4, Path.CURVE4, Path.CURVE4]),
                                 fc="none", ec=black, lw=1.1, alpha=.40, zorder=4, capstyle="round"))
    annotate(axis, language, (
        (("Frontal lobe","额叶"),(-1.53,1.69),(-3.35,2.63)),
        (("Temporal lobe","颞叶"),(-.92,-.28),(-3.35,-1.10)),
        (("Brainstem","脑干"),(.63,-1.53),(-2.60,-2.2)),
        (("Parietal lobe","顶叶"),(.90,1.74),(3.36,2.64)),
        (("Occipital lobe","枕叶"),(2.37,.82),(3.36,.93)),
        (("Cerebellum","小脑"),(1.88,-1.04),(3.36,-1.56)),
    ))


def flow_arrow(axis: Axes, points: list[Point], color: str) -> None:
    path = Path(points, [Path.MOVETO] + [Path.CURVE4] * (len(points) - 1))
    axis.add_patch(FancyArrowPatch(path=path, arrowstyle="-|>", mutation_scale=13,
                                   linewidth=2.35, color=color, zorder=6))


def draw_heart(axis: Axes, language: Language) -> None:
    # Colors encode relative oxygenation, including in the pulmonary vessels.
    blue, red = "#2365a2", "#bc354a"
    region(axis, (1.02,-2.26), [
        (-.28,-2.12),(-2.77,-1.26),(-2.55,.70),
        (-2.75,1.96),(-.83,2.25),(-.10,1.55),
        (.95,2.55),(2.63,1.76),(2.54,.50),
        (2.94,-.80),(1.95,-1.57),(1.02,-2.26),
    ], "#f8dedf", "#b46c75", 1.65)
    ellipse(axis, (-1.30,.70), (1.62,1.26), "#d9eaf7", blue)
    ellipse(axis, (-1.11,-.58), (1.55,1.62), "#bfd8ef", blue, -30)
    ellipse(axis, (1.27,.76), (1.65,1.24), "#fbdde1", red)
    ellipse(axis, (.95,-.82), (1.52,2.01), "#efbfc8", red, 14)
    for names, position in (
        (("Right\natrium","右心房"),(-1.31,.69)),
        (("Right\nventricle","右心室"),(-1.11,-.59)),
        (("Left\natrium","左心房"),(1.28,.76)),
        (("Left\nventricle","左心室"),(.96,-.85)),
    ):
        axis.text(*position, translated(names, language), ha="center", va="center",
                  fontsize=9.2, color=INK, zorder=7)
    flow_arrow(axis, [(-3.20,1.84),(-2.77,1.84),(-2.2,1.53),(-1.93,1.15)], blue)
    flow_arrow(axis, [(-1.67,.33),(-1.81,.20),(-1.76,.04),(-1.65,-.16)], blue)
    flow_arrow(axis, [(-.54,-.57),(-.09,-.22),(-.44,1.55),(-.43,2.49)], blue)
    flow_arrow(axis, [(3.20,1.86),(2.90,1.86),(2.33,1.64),(1.92,1.24)], red)
    flow_arrow(axis, [(1.55,.35),(1.68,.21),(1.59,-.06),(1.49,-.26)], red)
    flow_arrow(axis, [(1.34,-1.36),(2.83,-1.76),(2.95,-1.22),(3.38,-1.08)], red)
    outside = (
        (("From body\nVena cava","来自全身\n腔静脉"),(-3.35,1.87),"right",blue),
        (("To lungs\nPulmonary artery","前往肺部\n肺动脉"),(-.43,2.66),"center",blue),
        (("From lungs\nPulmonary veins","来自肺部\n肺静脉"),(3.36,1.88),"left",red),
        (("To body\nAorta","前往全身\n主动脉"),(3.52,-1.08),"left",red),
    )
    for label, position, alignment, color in outside:
        axis.text(*position, translated(label, language), ha=alignment,
                  va="center", fontsize=8.5, color=color, linespacing=1.23)
    for x, color, names in (
        (-3.32, blue, ("Lower oxygen", "低含氧血")),
        (.10, red, ("Higher oxygen", "高含氧血")),
    ):
        axis.plot([x,x+.26], [-2.56,-2.56], color=color, lw=2.2, zorder=3)
        axis.text(x+.36,-2.56, translated(names, language), color=INK,
                  fontsize=8.4, va="center")


def draw_cell(axis: Axes, language: Language) -> None:
    ellipse(axis, (0,0), (6.45, 4.7), "#dfedf4", "#6999b7", 5)
    ellipse(axis, (0,0), (6.20, 4.44), "#f2f8f8", "#b9d3df", 5)
    ellipse(axis, (-.56,.77), (2.07,1.83), "#dcd2f0", "#8a73b1", -10, 3)
    ellipse(axis, (-.56,.77), (1.80,1.57), "#cbbce6", "#b4a1d8", -10, 3)
    ellipse(axis, (-.68,.85), (.63,.60), "#9a78c1", "#8059a5", 0, 4)
    for index in range(4):
        axis.add_patch(Arc((-.55,.75), 2.44 + index * .32, 2.21 + index * .25,
                           angle=-5, theta1=145, theta2=294, lw=2.32,
                           capstyle="round", color="#6b9bbe", zorder=4))
    for x, y in ((-2.0,.52),(-1.91,.10),(-1.67,-.33),(-1.34,-.60),(-.97,-.82),(-1.77,.55),
                 (-1.48,-.24),(-1.16,-.51),(-.83,-.61),(-2.16,.15),(-.40,-.84)):
        dot(axis, (x,y), .037, "#426381")
    for index in range(5):
        axis.add_patch(Arc((1.15,.49-index*.17), 1.49-index*.12, .69-index*.058,
                           angle=10, theta1=191, theta2=343, lw=3.6,
                           capstyle="round", color="#d5889b", zorder=4))
    for x,y,r in ((1.89,.41,.10),(1.74,-.57,.13),(1.57,-.75,.08),(2.26,.16,.08)):
        dot(axis, (x,y), r, "#efb3bc")
    ellipse(axis, (2.05,1.0), (.52,.50), "#e6cbec", "#b18fc4", 8, 4)
    for x,y,angle in ((-1.44,-1.38,17),(1.10,-1.52,-14)):
        ellipse(axis, (x,y), (1.13,.53), "#f3b882", "#d57855", angle, 4)
        for offset in (-.24,-.01,.22):
            axis.add_patch(Arc((x+offset,y), .27,.31, angle=angle,
                               theta1=65, theta2=276, lw=1.4, ec="#be6e55", zorder=5))
    annotate(axis, language, (
        (("Nucleolus","核仁"),(-.68,.85),(-3.83,1.93)),
        (("Nuclear\nenvelope","核膜"),(-1.22,1.21),(-3.83,1.12)),
        (("Rough ER","粗面内质网"),(-1.74,-.51),(-3.83,-.43)),
        (("Mitochondrion","线粒体"),(-1.39,-1.37),(-3.83,-1.83)),
        (("Cell membrane","细胞膜"),(2.40,1.56),(3.63,1.95)),
        (("Lysosome","溶酶体"),(2.06,1.00),(3.63,1.01)),
        (("Golgi apparatus","高尔基体"),(1.27,-.30),(3.63,-.12)),
        (("Cytoplasm","细胞质"),(2.54,-.85),(3.63,-1.30)),
    ))


def draw_mitochondrion(axis: Axes, language: Language) -> None:
    region(axis, (-3.12,0), [
        (-3.2,1.11),(-2.17,1.64),(-.89,1.53),
        (.83,1.49),(2.79,1.72),(3.17,.67),
        (3.72,-.66),(2.36,-1.47),(.79,-1.46),
        (-1.49,-1.62),(-3.02,-1.32),(-3.12,0),
    ], "#dfd5ee", "#815fab", 2.15)
    upper: list[Point] = [(-2.75,.80),(-2.15,1.32),(-1.76,1.20)]
    for x, floor in ((-1.52,-.06),(-.77,-.39),(-.01,-.14),(.74,-.39),(1.51,-.08)):
        upper.extend(((x-.05,1.20),(x-.20,floor),(x,floor),
                      (x+.29,floor),(x+.11,1.18),(x+.41,1.19)))
    region(axis, (-2.85,-.01), [
        *upper,
        (2.47,1.17),(2.84,.98),(2.94,.5),
        (3.41,-.58),(2.07,-1.15),(.82,-1.17),
        (-1.32,-1.29),(-2.70,-1.04),(-2.85,-.01),
    ], "#f8eef8", "#9e66b2", 2.25, 3)
    t = np.linspace(0, 2 * np.pi, 100)
    axis.plot(-1.13+.28*np.cos(t)+.045*np.cos(3*t),
              -.78+.14*np.sin(t)+.027*np.sin(5*t), color="#5270a7", lw=1.65, zorder=4)
    for x,y in ((-2.45,-.32),(-2.15,-.48),(-1.78,-.61),(-.64,-.79),(-.37,-.20),(.41,-.76),
                (.55,-.59),(1.43,-.84),(1.66,-.58),(2.12,-.54),(2.38,-.65),(2.55,-.13)):
        dot(axis,(x,y),.038,"#9473af")
    annotate(axis, language, (
        (("Outer membrane","外膜"),(-2.21,1.40),(-3.52,2.24)),
        (("Matrix","基质"),(-2.57,-.72),(-3.52,-1.52)),
        (("Mitochondrial\nDNA","线粒体 DNA"),(-1.17,-.91),(-3.52,-2.36)),
        (("Inner membrane","内膜"),(2.63,.85),(3.57,2.19)),
        (("Cristae","线粒体嵴"),(.73,-.39),(3.57,.28)),
        (("Ribosomes","核糖体"),(2.34,-.60),(3.57,-1.65)),
    ))


def render_illustration(spec: IllustrationSpec, output_format: Format = "png") -> bytes:
    drawers = {
        "dna": draw_dna, "brain": draw_brain, "heart": draw_heart,
        "animal_cell": draw_cell, "mitochondrion": draw_mitochondrion,
    }
    with RENDER_LOCK:
        style = {
            "pdf.fonttype": 42, "svg.fonttype": "none", "svg.hashsalt": "innoscale-illustration",
            "text.parse_math": False, "text.usetex": False,
        }
        needs_cjk = spec.language == "zh" or any(
            east_asian_width(char) in ("W", "F") for char in (spec.title or "")
        )
        if needs_cjk:
            available = {entry.name for entry in fontManager.ttflist}
            cjk_font = next((name for name in CJK_FONTS if name in available), None)
            if cjk_font is None:
                raise ValueError("Chinese labels require a CJK font, such as Noto Sans CJK SC.")
            style["font.family"] = [cjk_font, "DejaVu Sans"]

        with rc_context(style), BytesIO() as buffer:
            figure = Figure(figsize=(8.7, 5.15), facecolor="white")
            FigureCanvasAgg(figure)
            try:
                axis = figure.add_axes((.04, .11, .92, .76), xlim=(-5.9, 5.9), ylim=(-2.82, 2.97), aspect="equal")
                axis.set_axis_off()
                drawers[spec.subject](axis, spec.language)
                title = spec.title or translated(TITLES[spec.subject], spec.language)
                title_width = sum(2 if east_asian_width(char) in ("W", "F") else 1 for char in title)
                title_size = min(19, 940 / title_width)
                figure.text(.5, .934, title, fontsize=title_size, weight="bold", ha="center", color=INK)
                note = translated(("Educational schematic  •  Simplified proportions", "教学示意图  •  形态与比例已简化"), spec.language)
                figure.text(.5, .065, note, fontsize=8.4, ha="center", color=LEADER)
                metadata = {"Date": None} if output_format == "svg" else {"CreationDate": None} if output_format == "pdf" else None
                figure.savefig(buffer, format=output_format, dpi=spec.dpi, metadata=metadata)
            finally:
                figure.clear()
            return buffer.getvalue()
