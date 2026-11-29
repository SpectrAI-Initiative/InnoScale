"""Generate private local-only credentials and a reproducible realm import.

Keycloak's database is external. Connection settings live in `.env.docker.local`
(and the sealed local env). This script never starts a database and never writes
KC_DB_PASSWORD into the Keycloak runtime env, so an old generated password cannot
override the external database.
"""
from pathlib import Path
import json, secrets, os, re

root = Path(__file__).resolve().parent
repo = root.parent.parent
runtime = root / "runtime"
runtime.mkdir(exist_ok=True)
os.chmod(runtime, 0o700)

secret_keys = ["KC_ADMIN_PASSWORD", "OIDC_SECRET", "AUTH_SECRET"]
env_file = runtime / "local.env"
if env_file.exists():
    values = dict(line.split("=", 1) for line in env_file.read_text().splitlines() if "=" in line)
else:
    values = {}
for key in secret_keys:
    values.setdefault(key, secrets.token_hex(24))
env_file.write_text("".join(f"{key}={values[key]}\n" for key in secret_keys))
env_file.chmod(0o600)

db_defaults = [
    ("KC_DB", "mysql"),
    ("KC_DB_URL", "jdbc:mysql://host.docker.internal:3307/keycloak"),
    ("KC_DB_USERNAME", "keycloak"),
    ("KC_DB_PASSWORD", "keycloak-local"),
]


def read_env(path):
    if not path.exists():
        return {}
    found = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        found[key] = value
    return found


# The business mysqld owns port 3306. An identity URL on that port is still one instance.
business_instance = re.compile(r"://(?:host\.docker\.internal|127\.0\.0\.1|localhost):3306/", re.I)


def usable(value):
    return bool(value) and not value.startswith("ssm:") and "identity-db" not in value and not business_instance.search(value)


sealed = read_env(repo / "config" / "secrets" / "docker.local.env")
app_env = repo / ".env.docker.local"
current = read_env(app_env)
if app_env.exists():
    lines = app_env.read_text(encoding="utf-8").splitlines()
    for key, fallback in db_defaults:
        if usable(current.get(key, "")):
            continue
        value = sealed[key] if usable(sealed.get(key, "")) else fallback
        replaced = False
        for index, line in enumerate(lines):
            if line.startswith(key + "="):
                lines[index] = f"{key}={value}"
                replaced = True
                break
        if not replaced:
            lines.append(f"{key}={value}")
        current[key] = value
    app_env.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")
    if not usable(current.get("AUTH_OIDC_CLIENT_SECRET", "")):
        lines = app_env.read_text(encoding="utf-8").splitlines()
        replaced = False
        for index, line in enumerate(lines):
            if line.startswith("AUTH_OIDC_CLIENT_SECRET="):
                lines[index] = "AUTH_OIDC_CLIENT_SECRET=" + values["OIDC_SECRET"]
                replaced = True
                break
        if not replaced:
            lines.append("AUTH_OIDC_CLIENT_SECRET=" + values["OIDC_SECRET"])
        app_env.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")
        print("Wrote AUTH_OIDC_CLIENT_SECRET from the local Keycloak client.")

resolved = current.get("KC_DB_URL", "")
if not usable(resolved):
    resolved = sealed.get("KC_DB_URL", "") if usable(sealed.get("KC_DB_URL", "")) else db_defaults[1][1]

realm = {
    "realm": "innoscale",
    "loginTheme": "innoscale",
    "displayName": "Innoscale",
    "enabled": True,
    "registrationAllowed": True,
    "registrationEmailAsUsername": True,
    "loginWithEmailAllowed": True,
    "verifyEmail": True,
    "resetPasswordAllowed": True,
    "sslRequired": "none",
    "bruteForceProtected": True,
    "passwordPolicy": "length(12)",
    "smtpServer": {
        "host": "mailpit",
        "port": "1025",
        "from": "accounts@innoscale.test",
        "fromDisplayName": "Innoscale",
        "ssl": "false",
        "starttls": "false",
        "auth": "false",
    },
    "clients": [{
        "clientId": "innoscale-local",
        "enabled": True,
        "publicClient": False,
        "secret": values["OIDC_SECRET"],
        "standardFlowEnabled": True,
        "directAccessGrantsEnabled": False,
        "redirectUris": [
            "http://127.0.0.1:3000/api/auth/oidc/callback",
            "http://localhost:3000/api/auth/oidc/callback",
            "http://localhost:3200/api/auth/oidc/callback",
        ],
        "webOrigins": ["http://127.0.0.1:3000", "http://localhost:3000", "http://localhost:3200"],
        "defaultClientScopes": ["web-origins", "acr", "profile", "email"],
        "attributes": {
            "pkce.code.challenge.method": "S256",
            "post.logout.redirect.uris": "http://127.0.0.1:3000/login##http://localhost:3000/login##http://localhost:3200/login",
        },
    }],
}
realm_file = runtime / "realm.json"
realm_file.write_text(json.dumps(realm, indent=2))
realm_file.chmod(0o600)
print("Local configuration ready. Keycloak database:", resolved)
print("Existing database realms are not overwritten on restart.")
