import csv
import io
import math
from collections.abc import Iterator
from threading import Lock
from typing import Annotated, Literal, Self

import seaborn as sns
from matplotlib import rc_context
from matplotlib.axes import Axes
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.figure import Figure
from pydantic import BaseModel, ConfigDict, Field, model_validator

Format = Literal["png", "svg", "pdf"]
Label = Annotated[str, Field(min_length=1, max_length=100)]
MAX_CSV_LENGTH = 80_000
MAX_ROWS = 5_000
PALETTE = ("#0072B2", "#D55E00", "#009E73", "#CC79A7", "#94632A", "#4B627B")
RENDER_LOCK = Lock()


class PlotSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["line", "scatter", "box"] = "line"
    x: Label = Field(description="Numeric X column for line/scatter, category column for box.")
    y: Label = Field(description="Numeric Y or observation column.")
    group: Label | None = Field(default=None, description="Optional series column for line/scatter.")
    yerr: Label | None = Field(default=None, description="Optional nonnegative symmetric error column for line/scatter.")
    error_label: Label | None = Field(default=None, description="Meaning of yerr, e.g. SD, SEM, or 95% CI half-width.")
    title: Label | None = None
    xlabel: Label | None = None
    ylabel: Label | None = None
    dpi: int = Field(default=200, ge=72, le=600)

    @model_validator(mode="after")
    def validate_options(self) -> Self:
        if self.kind == "box" and any(value is not None for value in (self.group, self.yerr, self.error_label)):
            raise ValueError("Box plots use the x column for groups. Omit group, yerr, and error_label.")
        if (self.yerr is None) != (self.error_label is None):
            raise ValueError("Provide yerr and error_label together.")
        return self


class PlotRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    csv_data: str = Field(min_length=1, max_length=MAX_CSV_LENGTH)
    spec: PlotSpec


def number(value: str, column: str, row_number: int) -> float:
    try:
        result = float(value)
    except ValueError as exc:
        raise ValueError(f"Row {row_number}: {column!r} needs a number.") from exc
    if not math.isfinite(result) or abs(result) > 1e100:
        raise ValueError(f"Row {row_number}: {column!r} needs a finite number within +/- 1e100.")
    return result


def read_rows(request: PlotRequest) -> Iterator[tuple[int, dict[str, str]]]:
    spec = request.spec
    reader = csv.reader(io.StringIO(request.csv_data.removeprefix("\ufeff"), newline=""), strict=True)
    header = next(reader, [])
    if not header or any(not name for name in header) or len(set(header)) != len(header):
        raise ValueError("CSV needs a header with unique, nonempty column names.")
    requested_columns = [name for name in (spec.x, spec.y, spec.group, spec.yerr) if name is not None]
    missing_columns = [name for name in requested_columns if name not in header]
    if missing_columns:
        raise ValueError(f"Missing CSV columns: {', '.join(missing_columns)}.")

    row_number = 1
    for row_number, values in enumerate(reader, start=2):
        if row_number > MAX_ROWS + 1:
            raise ValueError(f"At most {MAX_ROWS} data rows are supported.")
        if len(values) != len(header):
            raise ValueError(f"Row {row_number} has the wrong number of columns.")
        yield row_number, dict(zip(header, values))
    if row_number == 1:
        raise ValueError("CSV needs at least one data row.")


def group_label(value: str, row_number: int) -> str:
    label = value.strip()
    if not 1 <= len(label) <= 48:
        raise ValueError(f"Row {row_number}: group labels need 1 to 48 characters.")
    return label


def read_series(request: PlotRequest) -> dict[str, list[tuple[float, float, float | None]]]:
    spec = request.spec
    groups: dict[str, list[tuple[float, float, float | None]]] = {}
    for row_number, row in read_rows(request):
        x = number(row[spec.x], spec.x, row_number)
        y = number(row[spec.y], spec.y, row_number)
        yerr = number(row[spec.yerr], spec.yerr, row_number) if spec.yerr is not None else None
        if yerr is not None and yerr < 0:
            raise ValueError(f"Row {row_number}: yerr must be nonnegative.")
        group = group_label(row[spec.group], row_number) if spec.group is not None else ""
        groups.setdefault(group, []).append((x, y, yerr))
        if len(groups) > len(PALETTE):
            raise ValueError(f"At most {len(PALETTE)} groups are supported.")
    return groups


def read_observations(request: PlotRequest) -> tuple[list[str], list[float]]:
    categories: list[str] = []
    values: list[float] = []
    for row_number, row in read_rows(request):
        categories.append(group_label(row[request.spec.x], row_number))
        values.append(number(row[request.spec.y], request.spec.y, row_number))
    if len(set(categories)) > len(PALETTE):
        raise ValueError(f"At most {len(PALETTE)} groups are supported.")
    return categories, values


def draw_series(axis: Axes, request: PlotRequest) -> None:
    spec = request.spec
    groups = read_series(request)
    handles = []
    for points, color, marker in zip(groups.values(), PALETTE, "os^DvP"):
        ordered = sorted(points, key=lambda point: point[0]) if spec.kind == "line" else points
        x, y, errors = zip(*ordered)
        handle = axis.errorbar(
            x, y, yerr=errors if spec.yerr is not None else None,
            fmt=marker + ("-" if spec.kind == "line" else ""), color=color,
            markersize=4.5, linewidth=1.4, capsize=3,
        )
        handles.append(handle)
    if spec.group is not None:
        axis.legend(handles, list(groups), frameon=False)


def draw_boxes(axis: Axes, request: PlotRequest) -> None:
    categories, values = read_observations(request)
    palette = dict(zip(dict.fromkeys(categories), PALETTE))
    sns.boxplot(
        x=categories, y=values, hue=categories, palette=palette,
        whis=1.5, legend=False, ax=axis,
    )


def render(request: PlotRequest, output_format: Format) -> bytes:
    spec = request.spec
    style = {"pdf.fonttype": 42, "svg.fonttype": "none", "text.parse_math": False, "text.usetex": False}
    with RENDER_LOCK, rc_context(style), io.BytesIO() as buffer:
        figure = Figure(figsize=(5.5, 3.6), layout="constrained")
        FigureCanvasAgg(figure)
        try:
            axis = figure.subplots()
            if spec.kind == "box":
                draw_boxes(axis, request)
            else:
                draw_series(axis, request)
            axis.set_xlabel(spec.xlabel or spec.x)
            axis.set_ylabel(spec.ylabel or spec.y)
            if spec.title:
                axis.set_title(spec.title, loc="left", fontweight="bold", pad=12)
            if spec.error_label is not None:
                figure.supxlabel(f"Error bars: {spec.error_label}", x=0.04, ha="left", fontsize=8)
            axis.spines[["top", "right"]].set_visible(False)
            axis.set_axisbelow(True)
            axis.grid(axis="y", alpha=0.2, linewidth=0.7)
            figure.savefig(buffer, format=output_format, dpi=spec.dpi)
        finally:
            figure.clear()
        return buffer.getvalue()
