"""Linux UnifiedPush Connector2. A session-bus wake never launches an editor."""

import base64
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
import gi

gi.require_version("Secret", "1")
from gi.repository import GLib, Secret
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec


APP = "app.affine.RecordPush"
CHANNEL = "org.unifiedpush.Connector2"
DISTRIBUTOR = "org.unifiedpush.Distributor2"
NOTICES = "org.freedesktop.Notifications"
DATA = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
SERVICE = DATA / "dbus-1/services/app.affine.RecordPush.service"
DIRECTORY = DATA / "app.affine.RecordPush"
ACTIVE = DIRECTORY / "active"
TAG = {"slot": "primary"}
SCHEMA = Secret.Schema.new(
    APP, Secret.SchemaFlags.NONE,
    {"slot": Secret.SchemaAttributeType.STRING},
)
DEFAULT = {
    "supported": False, "native": "linux", "permission": "unsupported",
    "transport": "unavailable", "enabled": False,
}


def encode(raw):
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def state():
    raw = Secret.password_lookup_sync(SCHEMA, TAG, None)
    if not raw:
        return None
    device = json.loads(raw)
    origin = urllib.parse.urlsplit(device["origin"])
    if (origin.scheme != "https" or not origin.hostname or origin.path
            or origin.query or origin.fragment or origin.username or origin.password):
        raise ValueError("Invalid origin")
    return device


def store(device):
    if not Secret.password_store_sync(
        SCHEMA, TAG, Secret.COLLECTION_DEFAULT, "Hashieh notifications",
        json.dumps(device), None
    ):
        raise RuntimeError("Storage unavailable")


def identity(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def ownership(device):
    return {
        "origin": identity(device["origin"]),
        "account": identity(device["account"]),
        "grant": device["grant"],
    }


def approval():
    try:
        value = json.loads(ACTIVE.read_text())
        if (isinstance(value, dict) and set(value) == {"origin", "account", "grant"}
                and all(isinstance(field, str) and field for field in value.values())):
            return value
    except (FileNotFoundError, UnicodeError, ValueError):
        return None


def authorized(device):
    return (device and device.get("grant") and approval() == ownership(device)
            and SERVICE.exists() and SERVICE.read_text() == service())


def revoke():
    # This marker has no endpoint or secret. Deleting it also invalidates a
    # previously launched receiver if a locked keyring prevents erasure.
    ACTIVE.unlink(missing_ok=True)
    if SERVICE.exists() and SERVICE.read_text() == service():
        SERVICE.unlink()


def unlocked(bus):
    if not available(bus, "org.freedesktop.secrets"):
        return False
    service = Secret.Service.get_sync(Secret.ServiceFlags.LOAD_COLLECTIONS, None)
    default = Secret.Collection.for_alias_sync(
        service, Secret.COLLECTION_DEFAULT, Secret.CollectionFlags.NONE, None
    )
    return default and not default.get_locked()


@contextlib.contextmanager
def locked():
    DIRECTORY.mkdir(exist_ok=True, mode=0o700, parents=True)
    with (DIRECTORY / "state.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def service():
    script = str(Path(__file__).resolve())
    if not DATA.is_absolute() or any(c in script for c in "\n\r%"):
        raise ValueError("Unsupported installation path")
    return (
        "[D-BUS Service]\nName=" + APP +
        "\nExec=/usr/bin/python3 -I " + shlex.quote(script) + " receive\n"
    )


def publish(path, contents):
    # Publish a complete file exclusively. A killed helper can leave a
    # harmless temporary file, never a partial grant or D-Bus service.
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w") as prepared:
        prepared.write(contents)
        prepared.flush()
        os.fsync(prepared.fileno())
        os.link(prepared.name, path)


def activate(bus, device):
    SERVICE.parent.mkdir(exist_ok=True, mode=0o700, parents=True)
    if SERVICE.exists():
        if SERVICE.read_text() != service():
            raise RuntimeError("Conflicting service")
    else:
        publish(SERVICE, service())
    publish(ACTIVE, json.dumps(ownership(device)))
    bus.get_object("org.freedesktop.DBus", "/org/freedesktop/DBus").ReloadConfig(
        dbus_interface="org.freedesktop.DBus", timeout=2
    )


def available(bus, service_name):
    return bus.name_has_owner(service_name) or service_name in bus.list_activatable_names()


def provider(bus, device):
    return dbus.Interface(bus.get_object(
        device["distributor"], "/org/unifiedpush/Distributor", introspect=False
    ), DISTRIBUTOR)


def server(data):
    # Only the main process can perform an authenticated setup. It adds
    # the current account and credential and supplies no login tokens here.
    print(json.dumps({"server": data}), flush=True)
    value = json.loads(sys.stdin.readline(8192))
    if not isinstance(value, dict):
        raise RuntimeError("Setup rejected")
    return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def wake(device, action, **fields):
    body = {"platform": "linux", "previous": device["endpoint"], "action": action}
    request = urllib.request.Request(
        device["origin"] + "/api/extension-push/wake",
        json.dumps({**body, **fields}).encode(),
        {
            "Content-Type": "application/json",
            "X-Affine-Client-Kind": "native",
            "X-Affine-Record-Push": "1",
            "Authorization": "Bearer " + device["credential"],
        },
    )
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with client.open(request, timeout=4) as answer:
        if answer.status != 200:
            raise RuntimeError("Request rejected")
        return json.loads(answer.read(4096))


def remove(bus, device, notify=False):
    # Clear local delivery before attempting any network cleanup.
    revoke()
    Secret.password_clear_sync(SCHEMA, TAG, None)
    if device:
        with contextlib.suppress(Exception):
            provider(bus, device).Unregister(
                {"token": device["token"]}, signature="a{sv}", timeout=2
            )
        if notify:
            with contextlib.suppress(Exception):
                wake(device, "expire")


class Connector(dbus.service.Object):
    def __init__(self, bus, device, registering=False):
        self.bus = bus
        self.device = device
        self.registering = registering
        self.endpoint = None
        self.loop = GLib.MainLoop()
        self.owner = dbus.service.BusName(APP, bus=bus, do_not_queue=True)
        super().__init__(self.owner, "/org/unifiedpush/Connector")

    def valid(self, args, sender):
        token = args.get("token")
        try:
            return (
                isinstance(token, str)
                and secrets.compare_digest(token, self.device["token"])
                and self.bus.get_name_owner(self.device["distributor"]) == sender
            )
        except (TypeError, dbus.DBusException):
            return False

    def stop(self):
        self.loop.quit()
        return False

    def run(self):
        GLib.timeout_add_seconds(8, self.stop)
        self.loop.run()
        return self.endpoint

    def perform(self, action, **fields):
        try:
            with locked():
                if not authorized(self.device) or not unlocked(self.bus):
                    return
                current = state()
                if not authorized(current) or current["token"] != self.device["token"]:
                    return
                if action == "expire":
                    remove(self.bus, current, notify=True)
                elif action == "rotate":
                    if fields["endpoint"] != current["endpoint"]:
                        if wake(current, action, **fields).get("enabled") is True:
                            store({**current, **fields})
                elif action == "claim" and available(self.bus, NOTICES):
                    event = fields["event"]
                    if event and event in current["seen"]:
                        return
                    # The distributor's payload is never displayed or trusted.
                    # Server visibility and the atomic claim decide delivery.
                    if wake(current, action).get("show") is not True:
                        return
                    if event:
                        current["seen"] = (current["seen"] + [event])[-16:]
                        store(current)
                    notices = dbus.Interface(self.bus.get_object(
                        NOTICES, "/org/freedesktop/Notifications", introspect=False
                    ), NOTICES)
                    notices.Notify(
                        "Hashieh", 0, "", "Hashieh", "", [], {}, -1,
                        signature="susssasa{sv}i", timeout=2,
                    )
        except urllib.error.HTTPError as error:
            if error.code in (401, 403):
                with locked():
                    current = state()
                    if current and current["token"] == self.device["token"]:
                        remove(self.bus, current)
        except Exception:
            pass
        finally:
            # One short burst per activation. The editor and renderer stay closed.
            GLib.timeout_add(350, self.stop)

    @dbus.service.method(CHANNEL, in_signature="a{sv}", out_signature="a{sv}",
                         sender_keyword="sender", byte_arrays=True)
    def Message(self, args, sender=None):
        value = args.get("message")
        event = args.get("id", "")
        if (self.registering or not self.valid(args, sender)
                or not isinstance(value, bytes) or not 1 <= len(value) <= 4096
                or not isinstance(event, str) or len(event.encode()) > 100):
            return {}
        GLib.idle_add(lambda: self.perform("claim", event=str(event)))
        return {"id": event} if "id" in args else {}

    @dbus.service.method(CHANNEL, in_signature="a{sv}", out_signature="a{sv}",
                         sender_keyword="sender")
    def NewEndpoint(self, args, sender=None):
        endpoint = args.get("endpoint")
        if (not self.valid(args, sender) or not isinstance(endpoint, str)
                or not endpoint.startswith("https://") or len(endpoint.encode()) > 1000):
            return {}
        if self.registering:
            self.endpoint = str(endpoint)
            self.stop()
        else:
            GLib.idle_add(lambda: self.perform("rotate", endpoint=str(endpoint)))
        return {}

    @dbus.service.method(CHANNEL, in_signature="a{sv}", out_signature="a{sv}",
                         sender_keyword="sender")
    def Unregistered(self, args, sender=None):
        if self.valid(args, sender):
            if self.registering:
                self.stop()
            else:
                GLib.idle_add(lambda: self.perform("expire"))
        return {}


def register(bus, request, config):
    distributor = config["distributor"]
    device = {
        "distributor": distributor, "origin": request["origin"],
        "account": request["account"], "token": secrets.token_urlsafe(32),
        "grant": secrets.token_urlsafe(32),
        "credential": secrets.token_urlsafe(32), "seen": [],
    }
    connector = Connector(bus, device, registering=True)
    peer = provider(bus, device)
    try:
        answer = peer.Register(
            {"service": APP, "token": device["token"], "vapid": config["publicKey"],
             "description": "Hashieh"},
            signature="a{sv}", timeout=3,
        )
        if answer.get("success") != "REGISTRATION_SUCCEEDED":
            raise RuntimeError("Registration refused")
        device["endpoint"] = connector.run()
        if not device["endpoint"]:
            raise RuntimeError("Endpoint unavailable")
        # No payload is consumed, so the private decryption key can be
        # discarded immediately. Only an authenticated claim has meaning.
        public = ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        store(device)
        activate(bus, device)
        result = server({
            "action": "enable", "key": config["publicKey"], "distributor": distributor,
            "credential": device["credential"], "endpoint": device["endpoint"],
            "keys": {"p256dh": encode(public), "auth": secrets.token_urlsafe(16)},
        })
        if result.get("enabled") is not True:
            raise RuntimeError("Registration unavailable")
    except Exception:
        remove(bus, device)
        raise


def client():
    request = json.loads(sys.stdin.readline(8192))
    action = request["action"]
    with locked():
        old = approval()
        if old and (old["origin"] != identity(request["origin"]) or
                (action != "signout" and old["account"] != identity(request["account"]))):
            return DEFAULT
        closing = action in ("disable", "signout")
        if closing:
            revoke()
        bus = dbus.SessionBus()
        if not unlocked(bus):
            if action == "disable":
                server({"action": "disable"})
            return DEFAULT
        device = state()
        if device and not authorized(device):
            # A sign-out while locked already neutralized this registration.
            # Finish remote and keyring cleanup at the next unlocked start.
            remove(bus, device, notify=True)
            device = None
        elif not device and (old or ACTIVE.exists()):
            revoke()
        if device and (
            request["origin"] != device["origin"]
            or (action != "signout" and device["account"] != request["account"])
        ):
            return DEFAULT
        if closing:
            if action == "disable":
                server({"action": "disable"})
            return {**DEFAULT, "supported": True, "permission": "default",
                    "transport": "configured"}
        if action not in ("status", "enable") or not available(bus, NOTICES):
            return DEFAULT
        registration = (
            {"endpoint": device["endpoint"], "credential": device["credential"]}
            if device else {}
        )
        result = server({"action": "status", **registration})
        distributor = result.get("distributor")
        if not distributor or not result.get("publicKey"):
            return {**DEFAULT, "transport": "disabled", "supported": True,
                    "permission": "default"}
        if not re.fullmatch(r"org\.unifiedpush\.Distributor\.[A-Za-z0-9_.]+", distributor):
            return DEFAULT
        if not available(bus, distributor):
            return DEFAULT
        enabled = bool(device and result.get("enabled") is True
                       and device["distributor"] == distributor and SERVICE.exists()
                       and SERVICE.read_text() == service())
        if action == "enable" and not enabled:
            if device:
                remove(bus, device, notify=True)
            register(bus, request, result)
            enabled = True
        return {**DEFAULT, "transport": "configured", "supported": True,
                "enabled": enabled, "permission": "granted" if enabled else "default"}


def main():
    DBusGMainLoop(set_as_default=True)
    if sys.argv[1:] == ["receive"]:
        bus = dbus.SessionBus()
        if approval() and unlocked(bus):
            device = state()
            if authorized(device):
                Connector(bus, device).run()
    elif sys.argv[1:] == ["client"]:
        print(json.dumps({"result": client()}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Never put an endpoint, credential or provider response in a system log.
        sys.exit(1)
