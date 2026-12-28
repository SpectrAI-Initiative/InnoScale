"""When the login loop should stop following redirects.

The loop used to stop as soon as the URL was on the app's own host. Once the pre
deployment proxied Keycloak under that same host at /auth/, the very first redirect
satisfied it: nothing was ever submitted, and runs only kept working because a cookie
from an older login was still in the jar. Deleting that cookie made every run fail.
"""

import importlib.util
import pathlib

import pytest

spec = importlib.util.spec_from_file_location("bsh", pathlib.Path(__file__).with_name("bio_showcase_http.py"))
bsh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bsh)

BASE = bsh.BASE


@pytest.mark.parametrize("path", [
    "/auth/realms/innoscale/protocol/openid-connect/auth",
    "/auth/realms/innoscale/login-actions/authenticate",
    "/auth/realms/innoscale/login-actions/required-action",
])
def test_the_proxied_identity_provider_is_not_the_app(path):
    """Same origin as the app, still the login form: keep going."""
    assert bsh._back_at_app(BASE + path) is False


@pytest.mark.parametrize("path", ["/", "/api/auth/oidc/callback?code=x", "/workspace/abc"])
def test_the_app_itself_ends_the_loop(path):
    assert bsh._back_at_app(BASE + path) is True


def test_a_foreign_host_is_never_the_app():
    """Keycloak on its own host, the arrangement before the move."""
    assert bsh._back_at_app("https://keycloak.example.com/realms/innoscale/protocol/openid-connect/auth") is False


def test_a_host_that_merely_starts_with_the_base_is_not_the_app():
    """`startswith` on the whole URL is what broke; the path is what decides."""
    assert bsh._back_at_app(BASE + "/auth/") is False


def test_the_prefix_is_configurable_for_a_deployment_that_mounts_it_elsewhere(monkeypatch):
    monkeypatch.setattr(bsh, "IDP_PATH_PREFIX", "/identity/")
    assert bsh._back_at_app(BASE + "/identity/realms/x") is False
    assert bsh._back_at_app(BASE + "/auth/realms/x") is True
