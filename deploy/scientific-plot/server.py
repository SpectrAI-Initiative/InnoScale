import csv
from typing import cast

from mcp.server import MCPServer
from mcp.server.mcpserver import Image
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.transport_security import TransportSecurityMiddleware, TransportSecuritySettings
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from render import Format, PlotRequest, render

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
    Boxes summarize quartiles with 1.5 IQR whiskers and do not test significance.
    """
    try:
        png = render(plot, "png")
    except (csv.Error, ValueError) as exc:
        raise ToolError(str(exc)) from exc
    return Image(data=png, format="png")


@mcp.custom_route("/health", methods=["GET"])
async def health(_: Request) -> JSONResponse:
    return JSONResponse({"status": "ok"})


@mcp.custom_route("/v1/plots", methods=["POST"])
async def plot_endpoint(request: Request) -> Response:
    rejected = await request_security.validate_request(request, is_post=True)
    if rejected is not None:
        return rejected
    output_format = request.query_params.get("format", "png")
    if output_format not in MEDIA_TYPES:
        return JSONResponse({"error": "format must be png, svg, or pdf"}, status_code=422)
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_HTTP_BODY:
            return JSONResponse({"error": "Request body is too large."}, status_code=413)
        body.extend(chunk)

    try:
        plot = PlotRequest.model_validate_json(body)
        image = await run_in_threadpool(render, plot, cast(Format, output_format))
    except ValidationError as exc:
        errors = exc.errors(include_input=False, include_context=False)
        return JSONResponse({"errors": errors}, status_code=422)
    except (csv.Error, ValueError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)

    return Response(
        image, media_type=MEDIA_TYPES[output_format],
        headers={"Content-Disposition": f'attachment; filename="figure.{output_format}"', "Cache-Control": "no-store"},
    )


app = mcp.streamable_http_app(
    stateless_http=True,
    json_response=True,
    max_request_body_size=MAX_HTTP_BODY,
    transport_security=TRANSPORT_SECURITY,
)
