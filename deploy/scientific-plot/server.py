import csv
from typing import cast

from mcp.server import MCPServer
from mcp.server.mcpserver import Image
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.transport_security import TransportSecurityMiddleware, TransportSecuritySettings
from pydantic import TypeAdapter, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from diagram import DiagramSpec, render_diagram as draw_diagram
from illustration import IllustrationSpec, render_illustration as draw_illustration
from render import Format, PlotRequest, render
from structure import MoleculeSpec, ProteinSpec, render_molecule as draw_molecule, render_protein as draw_protein

mcp = MCPServer("InnoScale Scientific Plot")
MAX_HTTP_BODY = 512_000
MEDIA_TYPES = {"png": "image/png", "svg": "image/svg+xml", "pdf": "application/pdf"}
TRANSPORT_SECURITY = TransportSecuritySettings(
    allowed_hosts=["scientific-plot:8000", "127.0.0.1", "127.0.0.1:*", "localhost", "localhost:*"],
)
request_security = TransportSecurityMiddleware(TRANSPORT_SECURITY)


@mcp.tool()
def render_plot(plot: PlotRequest) -> Image:
    """Draw a scientific plot from inline CSV and return a PNG image.

    For line and scatter, select numeric x/y columns and optionally group or supply
    an explicit nonnegative symmetric yerr column with its error_label. For box,
    select a category column as x and numeric observations as y, one per row.
    Boxes summarize quartiles with 1.5 IQR whiskers. For hr, use effective
    temperature in kelvin and luminosity in solar units, optionally marking
    evolutionary track rows by an ID in the track column.
    """
    return render_image(render, plot)


@mcp.tool()
def render_diagram(spec: DiagramSpec) -> Image:
    """Draw a layered neural network or directed workflow such as a diffusion pipeline."""
    return render_image(draw_diagram, spec)


@mcp.tool()
def render_molecule(spec: MoleculeSpec) -> Image:
    """Render a molecule or reaction from SMILES. Draw supplied mechanism arrows where specified."""
    return render_image(draw_molecule, spec)


@mcp.tool()
def render_protein(spec: ProteinSpec) -> Image:
    """Draw a protein backbone ribbon from inline PDB or mmCIF coordinates."""
    return render_image(draw_protein, spec)


@mcp.tool()
def render_illustration(spec: IllustrationSpec) -> Image:
    """Draw a labeled teaching schematic of DNA, a brain, a heart, an animal cell, or a mitochondrion."""
    return render_image(draw_illustration, spec)


def render_image(renderer, spec) -> Image:
    try:
        png = renderer(spec, "png")
    except (csv.Error, ValueError) as exc:
        raise ToolError(str(exc)) from exc
    return Image(data=png, format="png")


@mcp.custom_route("/health", methods=["GET"])
async def health(_: Request) -> JSONResponse:
    return JSONResponse({"status": "ok"})


def register_render_route(
    path, spec_type, renderer, formats=("png", "svg", "pdf"), format_error="format must be png, svg, or pdf",
) -> None:
    validator = TypeAdapter(spec_type)

    @mcp.custom_route(path, methods=["POST"])
    async def endpoint(request: Request) -> Response:
        rejected = await request_security.validate_request(request, is_post=True)
        if rejected is not None:
            return rejected
        output_format = request.query_params.get("format", "png")
        if output_format not in formats:
            return JSONResponse({"error": format_error}, status_code=422)
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_HTTP_BODY:
                return JSONResponse({"error": "Request body is too large."}, status_code=413)
            body.extend(chunk)

        try:
            spec = validator.validate_json(body)
            data = await run_in_threadpool(renderer, spec, cast(Format, output_format))
        except ValidationError as exc:
            errors = exc.errors(include_input=False, include_context=False)
            return JSONResponse({"errors": errors}, status_code=422)
        except (csv.Error, ValueError) as exc:
            return JSONResponse({"error": str(exc)}, status_code=422)

        return Response(
            data, media_type=MEDIA_TYPES[output_format],
            headers={"Content-Disposition": f'attachment; filename="figure.{output_format}"', "Cache-Control": "no-store"},
        )


register_render_route("/v1/plots", PlotRequest, render)
register_render_route("/v1/diagrams", DiagramSpec, draw_diagram)
register_render_route(
    "/v1/molecules", MoleculeSpec, draw_molecule, formats=("png", "svg"), format_error="format must be png or svg",
)
register_render_route("/v1/proteins", ProteinSpec, draw_protein)
register_render_route("/v1/illustrations", IllustrationSpec, draw_illustration)


app = mcp.streamable_http_app(
    stateless_http=True,
    json_response=True,
    max_request_body_size=MAX_HTTP_BODY,
    transport_security=TRANSPORT_SECURITY,
)
