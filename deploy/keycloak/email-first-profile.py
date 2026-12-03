"""Prepare a Keycloak User Profile update from an exported configuration.

Run against the JSON from GET /admin/realms/<realm>/users/profile and inspect
the diff before updating that same realm. Keep the original for rollback.
"""
import json
import sys

profile = json.load(sys.stdin)
attributes = {item["name"]: item for item in profile["attributes"]}
for name in ("firstName", "lastName"):
    attribute = attributes[name]
    attribute.pop("required", None)
    for action in ("edit", "view"):
        attribute["permissions"][action] = [
            role for role in attribute["permissions"].get(action, []) if role != "user"
        ]

json.dump(profile, sys.stdout, ensure_ascii=False, indent=2)
print()
