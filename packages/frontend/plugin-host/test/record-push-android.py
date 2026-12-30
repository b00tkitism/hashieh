"""Launch test-only applications on an explicitly named disposable API 36 emulator.

Run from plugin-host with ANDROID_HOME, ANDROID_SERIAL, ADB, JAVA_HOME, TMPDIR
and the JDK on PATH. Pass the disposable AVD name as the only argument. Each
run builds two new packages under org.example.affine with a throwaway signer.
No changes are made to the device trust store, AFFiNE or other applications.
Use --build-only to compile and verify the fixture APKs without a device.
"""
import base64
import datetime
import http.server
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
import zipfile

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec


TEST = Path(__file__).resolve().with_suffix("")
MAIN = TEST.parents[2] / "apps/android/App/app/src/main"
JAVA = MAIN / "java/app/affine/pro/plugin"
SDK = Path(os.environ["ANDROID_HOME"])
JAR = SDK / "platforms/android-36/android.jar"
BT = SDK / "build-tools/36.0.0"
BUILD_ONLY = sys.argv[1:] == ["--build-only"]
SERIAL = "" if BUILD_ONLY else os.environ["ANDROID_SERIAL"]
ADB = [] if BUILD_ONLY else [os.environ["ADB"], "-s", SERIAL]
SCRATCH = tempfile.TemporaryDirectory(prefix="clients-push-android-")
ROOT = Path(SCRATCH.name)
CLIENT = "org.example.affine.pushclient"
PROVIDER = "org.example.affine.pushprovider"
SUFFIX = ".qa" + secrets.token_hex(4)
DEVICE = CLIENT + SUFFIX
PEER = PROVIDER + SUFFIX
POST = "android.permission.POST_NOTIFICATIONS"
ENDPOINT = "https://provider.fixture.invalid/delivery/"
ANDROID = "{http://schemas.android.com/apk/res/android}"
ET.register_namespace("android", ANDROID[1:-1])


def adb(*args, check=True, timeout=100):
    response = subprocess.run([*ADB, *args], check=check, timeout=timeout,
                              capture_output=True, text=True)
    return response.stdout.strip()


def wait(probe, reason, timeout=155):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = probe()
        if value:
            return value
        time.sleep(0.65)
    raise RuntimeError("Timed out waiting for " + reason)


def credentials():
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.oid.NameOID.COMMON_NAME, "fixture.invalid")])
    now = datetime.datetime.now(datetime.timezone.utc)
    certificate = (
        x509.CertificateBuilder().subject_name(name).issuer_name(name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(hours=2))
        .add_extension(x509.SubjectAlternativeName([
            x509.IPAddress(ipaddress.ip_address("10.0.2.2"))
        ]), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    (ROOT / "qa.pem").write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    (ROOT / "qa.key").write_bytes(key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ))
    subprocess.run(["keytool", "-genkeypair", "-alias", "fixture", "-keystore", ROOT / "qa.p12",
                    "-keyalg", "RSA", "-dname", "CN=fixture", "-validity", "1",
                    "-storepass", "onlyfixtures"], check=True, stdout=subprocess.DEVNULL)
    return base64.urlsafe_b64encode(key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )).decode().rstrip("=")


class Fake(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/api/extension-push/wake" and data.get("action") == "claim":
            # Count attempts before auth, including requests with expired credentials.
            self.server.attempts += 1
        assert data["platform"] == "android"
        assert not self.headers.get("Cookie")
        assert self.headers["X-Affine-Client-Kind"] == "native"
        assert self.headers["X-Affine-Record-Push"] == "1"
        result = None
        bearer = self.headers["Authorization"]
        if self.path == "/api/extension-push/native" and bearer == "Bearer synthetic-active-login":
            assert data["account"] == "fixture"
            if data["action"] == "status":
                result = {"enabled": self.server.current == data.get("credential", "-"),
                          "publicKey": self.server.key, "distributor": PEER}
            if data["action"] == "enable" and data["endpoint"] == ENDPOINT + "1":
                assert data["key"] == self.server.key
                assert data["distributor"] == PEER
                self.server.current = data["credential"]
                self.server.endpoint = data["endpoint"]
                result = {"enabled": True}
            if data["action"] == "disable":
                self.server.current = None
                result = {"enabled": False}
        if (self.path == "/api/extension-push/wake" and self.server.current
                and bearer == "Bearer " + self.server.current
                and data["previous"] == self.server.endpoint):
            if data["action"] == "claim":
                if self.server.revoked:
                    self.server.current = None
                else:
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


def build(package):
    client = package == CLIENT
    directory = ROOT / package
    directory.mkdir()
    manifest = ET.fromstring(f"""
        <manifest xmlns:android="{ANDROID[1:-1]}" package="{package + SUFFIX}"
            android:versionCode="1" android:versionName="1.0.0">
            <uses-sdk android:minSdkVersion="34" android:targetSdkVersion="36"/>
            <queries><package android:name="{PEER if client else DEVICE}"/></queries>
            <application android:debuggable="true" android:label="Fixture">
                <activity android:name="{package}.{('Client' if client else 'Launcher')}"
                    android:theme="@android:style/{'Theme.Material.Light.NoActionBar' if client else 'Theme.NoDisplay'}" android:exported="true">
                    <intent-filter>
                        <action android:name="android.intent.action.MAIN"/>
                        <category android:name="android.intent.category.LAUNCHER"/>
                    </intent-filter>
                </activity>
            </application>
        </manifest>
    """)
    app = manifest.find("application")
    if client:
        production = ET.parse(MAIN / "AndroidManifest.xml")
        for permission in production.findall("uses-permission"):
            if permission.get(ANDROID + "name") in (POST, "android.permission.INTERNET"):
                manifest.append(permission)
        for tag in ("receiver", "service"):
            for component in production.findall("application/" + tag):
                name = component.get(ANDROID + "name")
                if name.startswith(".plugin.RecordPush"):
                    component.set(ANDROID + "name", "app.affine.pro" + name)
                    app.append(component)
        app.set(ANDROID + "networkSecurityConfig", "@xml/local")
        (directory / "res/raw").mkdir(parents=True)
        (directory / "res/xml").mkdir(parents=True)
        (directory / "res/raw/qa.pem").write_bytes((ROOT / "qa.pem").read_bytes())
        (directory / "res/xml/local.xml").write_text(
            '<network-security-config><base-config><trust-anchors>'
            '<certificates src="@raw/qa"/></trust-anchors></base-config></network-security-config>')
        sources = [TEST / "Client.java", *sorted(JAVA.glob("RecordPush*.java"))]
    else:
        receiver = ET.SubElement(app, "receiver", {
            ANDROID + "name": PROVIDER + ".Distributor", ANDROID + "exported": "true"})
        actions = ET.SubElement(receiver, "intent-filter")
        for action in ("REGISTER", "UNREGISTER", "MESSAGE_ACK"):
            ET.SubElement(actions, "action", {
                ANDROID + "name": "org.unifiedpush.android.distributor." + action})
        for action in ("wake", "rotate", "prepare"):
            ET.SubElement(actions, "action", {ANDROID + "name": "fixture." + action})
        sources = [TEST / "Distributor.java", TEST / "Launcher.java"]
    ET.ElementTree(manifest).write(directory / "AndroidManifest.xml", encoding="utf-8")

    def run(*cmd):
        subprocess.run(cmd, check=True, cwd=directory, timeout=90, stdout=subprocess.DEVNULL)
    run("javac", "--release", "17", "-cp", JAR, "-d", "classes", *sources)
    run("jar", "cf", "classes.jar", "-C", "classes", ".")
    run(BT / "d8", "--min-api", "34", "--lib", JAR, "--output", ".", "classes.jar")
    if client:
        run(BT / "aapt2", "compile", "--dir", "res", "-o", "compiled.zip")
    run(BT / "aapt2", "link", "-I", JAR, "--manifest", "AndroidManifest.xml",
        "-o", "unsigned.apk", *(["compiled.zip"] if client else []))
    with zipfile.ZipFile(directory / "unsigned.apk", "a") as apk:
        apk.write(directory / "classes.dex", "classes.dex")
    run(BT / "zipalign", "-f", "4", "unsigned.apk", "app.apk")
    run(BT / "apksigner", "sign", "--ks", ROOT / "qa.p12",
        "--ks-pass", "pass:onlyfixtures", "app.apk")
    run(BT / "apksigner", "verify", "app.apk")
    if not BUILD_ONLY:
        installed = adb("install", str(directory / "app.apk"), timeout=180)
        assert "Success" in installed


def request(server, action):
    marker = secrets.token_hex(8)
    print("Y12 Android fixture action " + action, flush=True)
    adb("shell", "am", "start", "-n", DEVICE + "/" + CLIENT + ".Client",
        "--es", "origin", "https://10.0.2.2:" + str(server.server_port),
        "--es", "action", action, "--es", "marker", marker)

    def accepted():
        raw = adb("shell", "run-as", DEVICE, "cat", "files/result", check=False)
        try:
            result = json.loads(raw)
        except ValueError:
            return None
        return result if result.get("marker") == marker else None

    value = wait(accepted, action)
    if "failure" in value:
        raise RuntimeError(f"{action} failed at {value['step']} with {value['failure']}")
    return value


def closed():
    def stopped():
        # am kill removes a background process without force-stopping its receiver.
        adb("shell", "am", "kill", "--user", "0", DEVICE)
        # A transport error must never count as a stopped process.
        return adb("shell", f"pidof {DEVICE} >/dev/null; [ $? = 1 ] && echo absent || echo running") == "absent"
    wait(stopped, "closed client")


def visible():
    return "|" + DEVICE + "|19747|" in adb("shell", "cmd", "notification", "list")


def marker(name):
    raw = adb("shell", "run-as", PEER, "cat", "shared_prefs/markers.xml", check=False)
    try:
        values = ET.fromstring(raw)
    except ET.ParseError:
        return None
    return next((int(item.attrib["value"]) for item in values
                 if item.attrib.get("name") == name), 0)


def notify(event, identifier, count=1, ack=True):
    adb("shell", "am", "broadcast", "-n", PEER + "/" + PROVIDER + ".Distributor",
        "-a", "fixture." + event, "--es", "id", identifier)
    if event == "prepare":
        wait(lambda: marker("prepared") == 1, "distributor ready")
        return
    wait(lambda: marker("finished-" + identifier) == count, "dispatch of " + identifier)
    if ack:
        wait(lambda: marker("ack-" + identifier) == count, "acknowledgment of " + identifier)
    else:
        assert marker("ack-" + identifier) == 0


def device_files():
    return adb("shell", "run-as", DEVICE, "ls", "-a", "no_backup").splitlines()


def delivered(server):
    # Avoid an unrelated UI launch. Only the two fresh fixture packages
    # leave their initially stopped state.
    adb("shell", "cmd", "package", "unstop", "--user", "0", PEER)
    adb("shell", "cmd", "package", "unstop", "--user", "0", DEVICE)
    notify("prepare", "initial")
    denied = request(server, "denied")
    assert denied["permission"] == "denied" and not denied["enabled"] and not server.current
    adb("shell", "pm", "grant", DEVICE, POST)
    assert request(server, "enable")["enabled"] and server.current
    assert marker("interactive-registration") == 1
    assert request(server, "status")["enabled"]
    assert "record-push.bin" in device_files()
    print("Y12 Android denied permission, granted and enrolled", flush=True)
    closed()
    notify("wake", "first")
    wait(lambda: server.claims == 1, "cold claim")
    wait(visible, "visible Android notification")
    print("Y12 Android process was absent before cold wake and OS display", flush=True)
    closed()
    notify("wake", "first", count=2)
    assert server.attempts == server.claims == 1
    notify("rotate", "second")
    wait(lambda: server.endpoint == ENDPOINT + "2", "endpoint rotation")
    assert server.claims == 1
    server.revoked = True
    closed()
    notify("wake", "revoked")
    wait(lambda: server.claims == 2, "server rejection")
    wait(lambda: not visible(), "revocation cleared notification")
    assert not request(server, "status")["enabled"]
    server.revoked = False
    assert request(server, "enable")["enabled"]
    closed()
    adb("shell", "pm", "revoke", DEVICE, POST)
    notify("wake", "disabled")
    wait(lambda: not server.current, "OS permission cleanup")
    assert server.claims == 2 and not visible()
    print("Y12 Android duplicate, rotation, server denial and permission loss verified", flush=True)
    adb("shell", "pm", "grant", DEVICE, POST)
    assert request(server, "enable")["enabled"]
    assert not request(server, "disable")["enabled"] and not server.current
    assert request(server, "enable")["enabled"]
    assert marker("interactive-registration") == 4
    assert request(server, "signout")["signedOut"] and not server.current
    assert not any(name.startswith("record-push.bin") for name in device_files())
    closed()
    server.pending = True
    notify("wake", "signed-out", ack=False)
    assert server.attempts == server.claims == 2 and not visible()
    print("Y12 Android sign-out and disabled registration verified; distributor and gateway simulated")


def main():
    if not __debug__:
        raise SystemExit("Tests require Python assertions")
    if BUILD_ONLY:
        credentials()
        build(PROVIDER)
        build(CLIENT)
        print("Verified both API 36 fixture APKs. No device was used.")
        return
    if len(sys.argv) != 2 or not re.fullmatch("emulator-[0-9]+", SERIAL):
        raise SystemExit("Pass a dedicated disposable AVD name and ANDROID_SERIAL=emulator-<port>")
    assert adb("emu", "avd", "name").splitlines()[0] == sys.argv[1]
    assert adb("shell", "getprop", "ro.kernel.qemu") == "1"
    assert adb("shell", "getprop", "ro.build.version.sdk") == "36"
    assert adb("shell", "getprop", "sys.boot_completed") == "1"
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake) as server:
        server.key = credentials()
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(ROOT / "qa.pem", ROOT / "qa.key")
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        server.current = None
        server.endpoint = None
        server.attempts = 0
        server.claims = 0
        server.pending = True
        server.revoked = False
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            build(PROVIDER)
            build(CLIENT)
            print("Y12 Android emulator installed isolated synthetic fixture pair " + SUFFIX, flush=True)
            delivered(server)
        finally:
            server.shutdown()


if __name__ == "__main__":
    main()
