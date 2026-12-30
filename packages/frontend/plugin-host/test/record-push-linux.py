"""Launch a private session bus, synthetic distributor and isolated keyring.

Run with /usr/bin/python3 -I test/record-push-linux.py from plugin-host.
The output distinguishes OS process activation from actual provider delivery.
"""
import base64
import datetime
import http.server
import ipaddress
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import tempfile
import threading
import time

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
import gi
gi.require_version("Secret", "1")
from gi.repository import GLib, Secret
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec


def isolated():
    root = Path(tempfile.mkdtemp(prefix="clients-dbus-"))
    env = {"HOME": str(root), "PATH": os.environ["PATH"], "LANG": "C.UTF-8"}
    for kind in ("DATA_HOME", "RUNTIME_DIR", "CONFIG_HOME", "CACHE_HOME"):
        directory = root / kind
        directory.mkdir(mode=0o700)
        env["XDG_" + kind] = str(directory)
    (root / "DATA_HOME/dbus-1/services").mkdir(parents=True)
    env["SSL_CERT_FILE"] = env["NODE_EXTRA_CA_CERTS"] = str(root / "test.pem")
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.oid.NameOID.COMMON_NAME, "fixture.invalid")])
    now = datetime.datetime.now(datetime.timezone.utc)
    certificate = (
        x509.CertificateBuilder().subject_name(name).issuer_name(name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=1))
        .not_valid_after(now + datetime.timedelta(hours=1))
        .add_extension(x509.SubjectAlternativeName([
            x509.IPAddress(ipaddress.ip_address("127.0.0.1"))
        ]), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    (root / "test.pem").write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    (root / "test.key").write_bytes(key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ))
    subprocess.run(
        ["dbus-run-session", "--", "/usr/bin/python3", "-I", __file__, "isolated"],
        env=env, check=True, timeout=100,
    )


APP = "app.affine.RecordPush"
CHANNEL = "org.unifiedpush.Connector2"
DISTRIBUTOR = "org.unifiedpush.Distributor2"
PEER = "org.unifiedpush.Distributor.Fixture"
NOTICES = "org.freedesktop.Notifications"
ENDPOINT = "https://provider.fixture.invalid/delivery/1"
ROTATED = "https://provider.fixture.invalid/delivery/2"
public = ec.generate_private_key(ec.SECP256R1()).public_key()
KEY = base64.urlsafe_b64encode(public.public_bytes(
    serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
)).decode().rstrip("=")


class Fake(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        result = None
        bearer = self.headers.get("Authorization", "")
        if self.path == "/api/extension-push/native" and bearer == "Bearer synthetic-active-login":
            if data["action"] == "status":
                result = {"enabled": self.server.current == data.get("credential", "-"),
                          "publicKey": KEY, "distributor": PEER}
            if data["action"] == "enable" and data["endpoint"] == ENDPOINT:
                self.server.current = data["credential"]
                self.server.endpoint = ENDPOINT
                result = {"enabled": True}
            if data["action"] == "disable":
                self.server.current = None
                result = {"enabled": False}
        if (self.path == "/api/extension-push/wake" and self.server.current
                and bearer == "Bearer " + self.server.current
                and data["previous"] == self.server.endpoint):
            if data["action"] == "claim":
                result = {"show": self.server.pending}
                self.server.pending = False
                self.server.claims += 1
            if data["action"] == "rotate":
                self.server.endpoint = data["endpoint"]
                result = {"enabled": True}
            if data["action"] == "expire":
                self.server.current = None
                result = {"enabled": False}
        self.send_response(200 if result else 403)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(result or {}).encode())


class Provider(dbus.service.Object):
    def __init__(self, bus):
        self.bus = bus
        self.name = dbus.service.BusName(PEER, bus=bus, do_not_queue=True)
        super().__init__(self.name, "/org/unifiedpush/Distributor")
        self.token = None
        self.acked = []
        self.failure = False

    def send(self, name, **fields):
        connector = dbus.Interface(self.bus.get_object(
            APP, "/org/unifiedpush/Connector", introspect=False
        ), CHANNEL)
        def error(*args):
            self.failure = True
        getattr(connector, name)(
            {"token": self.token, **fields}, signature="a{sv}",
            reply_handler=lambda result: self.acked.append(dict(result)),
            error_handler=error, timeout=12
        )

    @dbus.service.method(DISTRIBUTOR, in_signature="a{sv}", out_signature="a{sv}")
    def Register(self, data):
        if data.get("vapid") != KEY or data.get("service") != APP:
            return {"success": "REGISTRATION_FAILED", "reason": "INTERNAL_ERROR"}
        self.token = data["token"]
        GLib.idle_add(lambda: self.send("NewEndpoint", endpoint=ENDPOINT))
        return {"success": "REGISTRATION_SUCCEEDED"}

    @dbus.service.method(DISTRIBUTOR, in_signature="a{sv}", out_signature="a{sv}")
    def Unregister(self, data):
        if data.get("token") == self.token:
            self.token = None
        return {}


class Notifications(dbus.service.Object):
    def __init__(self, bus):
        self.name = dbus.service.BusName(NOTICES, bus=bus, do_not_queue=True)
        super().__init__(self.name, "/org/freedesktop/Notifications")
        self.shown = []

    @dbus.service.method(NOTICES, in_signature="susssasa{sv}i", out_signature="u")
    def Notify(self, app, previous, icon, title, body, actions, hints, timeout):
        self.shown.append((str(title), str(body)))
        return 1


def wait(condition, message, seconds=15):
    until = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > until:
            raise RuntimeError(message)
        GLib.MainContext.default().iteration(False)
        time.sleep(0.01)


def run():
    root = Path.home()
    assert root.name.startswith("clients-dbus-") and os.environ["XDG_DATA_HOME"] == str(root / "DATA_HOME")
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    password = secrets.token_bytes(16).hex().encode()

    def unlock():
        daemon = subprocess.Popen(
            ["gnome-keyring-daemon", "--foreground", "--components=secrets", "--unlock"],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        daemon.stdin.write(password)
        daemon.stdin.close()
        wait(lambda: bus.name_has_owner("org.freedesktop.secrets"), "Private keyring failed")
        return daemon

    keyring = unlock()
    listener = Notifications(bus)
    alerts = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
    alerts.current = None
    alerts.pending = True
    alerts.claims = 0
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(root / "test.pem", root / "test.key")
    alerts.socket = context.wrap_socket(alerts.socket, server_side=True)
    threading.Thread(target=alerts.serve_forever, daemon=True).start()
    origin = "https://127.0.0.1:" + str(alerts.server_port)

    def app(action, endpoint=origin):
        command = ["node", str(Path(__file__).with_name("record-push-linux-driver.mjs")), endpoint, action]
        with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
            wait(lambda: process.poll() is not None, "Desktop adapter failed to return", 28)
            if process.returncode:
                raise RuntimeError("Adapter process failed")
            return json.loads(process.stdout.read())

    try:
        assert not app("status")["supported"]
        provider = Provider(bus)
        assert app("status")["supported"], "Status unavailable"
        assert not provider.token
        grant = root / "DATA_HOME/app.affine.RecordPush/active"
        service = root / "DATA_HOME/dbus-1/services/app.affine.RecordPush.service"
        assert not app("cancel")["enabled"], "Pending registration escaped sign-out"
        assert not service.exists() and not grant.exists() and not provider.token
        assert app("enable")["enabled"], "Registration failed"
        assert provider.token and alerts.current and not bus.name_has_owner(APP)
        assert grant.exists() and service.exists()
        app("signout", "https://127.0.0.1:1")
        assert app("status")["enabled"], "A different server changed local consent"

        def activate(name, **fields):
            assert not bus.name_has_owner(APP), "Editor or receiver still running"
            count = len(provider.acked)
            provider.send(name, **fields)
            wait(lambda: len(provider.acked) > count or provider.failure, "D-Bus did not activate receiver")
            assert not provider.failure
            wait(lambda: not bus.name_has_owner(APP), "Receiver did not exit")
            if name == "Message":
                assert provider.acked[-1]["id"] == fields["id"]

        content = dbus.ByteArray(secrets.token_bytes(128))
        activate("Message", message=content, id="first")
        assert listener.shown == [("Hashieh", "")] and alerts.claims == 1
        activate("Message", message=content, id="first")
        assert len(listener.shown) == alerts.claims == 1
        activate("NewEndpoint", endpoint=ROTATED)
        assert alerts.endpoint == ROTATED
        activate("Message", message=content, id="revoked")
        assert alerts.claims == 2 and len(listener.shown) == 1
        app("signout")
        assert not alerts.current and not provider.token
        assert not service.exists() and not grant.exists()
        assert app("enable")["enabled"]
        private = Secret.Service.get_sync(Secret.ServiceFlags.LOAD_COLLECTIONS, None)
        default = Secret.Collection.for_alias_sync(
            private, Secret.COLLECTION_DEFAULT, Secret.CollectionFlags.NONE, None
        )
        assert private.lock_sync([default], None)[0] == 1
        wait(lambda: default.get_locked(), "Keyring did not lock")
        assert not app("status")["supported"]
        app("signout")
        assert not service.exists() and not grant.exists()
        # Restart only this test's private keyring. Its encrypted registration
        # must remain inert when the credential becomes readable again.
        keyring.terminate()
        keyring.wait(timeout=5)
        wait(lambda: not bus.name_has_owner("org.freedesktop.secrets"), "Stale test keyring")
        keyring = unlock()
        assert not app("status")["enabled"]
        assert not provider.token and not alerts.current
        assert app("enable")["enabled"] and not app("disable")["enabled"]
        assert not provider.token and not alerts.current
        print("Y12 pending cancellation, origin isolation, locked-keyring sign-out, unlock and disable verified")
        print("Y12 real session bus activated a closed receiver. Synthetic provider and notification daemon verified delivery, duplicate, rotation, denial and sign-out.")
    finally:
        alerts.shutdown()
        keyring.terminate()
        keyring.wait(timeout=5)


if __name__ == "__main__":
    if sys.argv[1:] == ["isolated"]:
        run()
    else:
        isolated()
