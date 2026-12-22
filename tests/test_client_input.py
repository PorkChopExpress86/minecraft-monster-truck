"""Client Input Run building blocks: uinput virtual input behind a focus guard (ADR-0019)."""
import struct
import sys

import pytest

from frames import palette_shots
from scripts.screenshot_judge import judge_palette

from scripts import linux_input


class FakeDevice:
    def __init__(self):
        self.events = []

    def emit(self, etype, code, value):
        self.events.append((etype, code, value))

    def close(self):
        self.events.append("closed")


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def make_input(guard=lambda: None):
    clock = Clock()
    device = FakeDevice()
    return linux_input.VirtualInput(guard, device=device, clock=clock, sleep=clock.sleep), device, clock


def keys(events):
    """Key transitions only, as (key code, down)."""
    return [(code, value) for etype, code, value in (e for e in events if e != "closed") if etype == linux_input.EV_KEY]


@pytest.mark.skipif(sys.platform != "linux", reason="struct input_event uses the Linux C long size")
def test_event_bytes_is_a_kernel_input_event():
    data = linux_input.event_bytes(linux_input.EV_KEY, 30, 1)
    assert len(data) == struct.calcsize("llHHi") == 24
    assert struct.unpack("llHHi", data)[2:] == (linux_input.EV_KEY, 30, 1)


def test_tap_checks_focus_then_presses_and_releases_with_a_sync_after_each():
    calls = []
    virtual, device, _ = make_input(guard=lambda: calls.append("guard"))
    virtual.tap("a")
    a = linux_input.KEYS["a"]
    assert calls == ["guard"]
    assert device.events == [(linux_input.EV_KEY, a, 1), (linux_input.EV_SYN, 0, 0),
                             (linux_input.EV_KEY, a, 0), (linux_input.EV_SYN, 0, 0)]


def test_typing_a_colon_holds_shift_around_semicolon():
    virtual, device, _ = make_input()
    virtual.type_text("1:")
    shift, semicolon, one = (linux_input.KEYS[k] for k in ("shift", ";", "1"))
    assert keys(device.events) == [(one, 1), (one, 0), (shift, 1), (semicolon, 1), (semicolon, 0), (shift, 0)]


def test_typing_a_character_without_a_key_is_refused_before_any_input():
    virtual, device, _ = make_input()
    with pytest.raises(ValueError, match="'@'"):
        virtual.type_text("a@")
    assert device.events == []


def test_hold_keeps_keys_down_for_the_duration_and_rechecks_focus():
    checks = []
    virtual, device, clock = make_input(guard=lambda: checks.append(clock.now))
    virtual.hold(["w", "a"], 1.0)
    w, a = linux_input.KEYS["w"], linux_input.KEYS["a"]
    assert keys(device.events) == [(w, 1), (a, 1), (w, 0), (a, 0)]
    assert clock.now == pytest.approx(1.0, abs=0.06)
    assert len(checks) >= 4, "focus is rechecked while keys are held"


def test_held_keys_go_down_together_after_one_focus_check():
    # A focus check takes a KWin round trip; one between W and Space would drive the truck on W alone.
    log = []
    virtual, device, _ = make_input(guard=lambda: log.append("guard"))
    device.emit = lambda etype, code, value: log.append((etype, code, value))
    virtual.hold(["w", "space"], 0.01)
    w, space = linux_input.KEYS["w"], linux_input.KEYS["space"]
    first_presses = log[:log.index((linux_input.EV_KEY, space, 1)) + 1]
    assert first_presses.count("guard") == 1 and first_presses[0] == "guard"
    assert (linux_input.EV_KEY, w, 1) in first_presses


def test_losing_focus_while_holding_releases_every_key_before_aborting():
    state = {"calls": 0}

    def guard():
        state["calls"] += 1
        if state["calls"] == 3:
            raise linux_input.FocusLost("active window is Konsole")

    virtual, device, _ = make_input(guard=guard)
    with pytest.raises(linux_input.FocusLost):
        virtual.hold(["w", "space"], 2.0)
    w, space = linux_input.KEYS["w"], linux_input.KEYS["space"]
    assert keys(device.events) == [(w, 1), (space, 1), (w, 0), (space, 0)], "no key is left pressed"


def test_on_tick_runs_during_a_hold_and_can_end_it_early():
    virtual, device, clock = make_input()
    seen = []
    virtual.hold(["w"], 5.0, on_tick=lambda: seen.append(clock.now) or len(seen) == 3)
    assert len(seen) == 3 and clock.now < 1.0
    assert keys(device.events)[-1] == (linux_input.KEYS["w"], 0)


def test_mouse_moves_in_steps_that_add_up_to_the_requested_distance():
    virtual, device, _ = make_input()
    virtual.move_mouse(301, -10, steps=4)
    moves = [(code, value) for etype, code, value in device.events if etype == linux_input.EV_REL]
    assert sum(v for c, v in moves if c == linux_input.REL_X) == 301
    assert sum(v for c, v in moves if c == linux_input.REL_Y) == -10
    assert len([1 for c, _ in moves if c == linux_input.REL_X]) == 4


def test_close_releases_held_keys_and_closes_the_device():
    virtual, device, _ = make_input()
    virtual.press("shift")
    virtual.close()
    assert keys(device.events)[-1] == (linux_input.KEYS["shift"], 0)
    assert device.events[-1] == "closed"


# ---------- WebSocket channel (Bedrock /connect) ----------

import base64  # noqa: E402
import json  # noqa: E402
import os  # noqa: E402
import socket  # noqa: E402
import threading  # noqa: E402

from scripts import client_ws  # noqa: E402


class FakeMinecraft:
    """The client side of /connect: masked frames, as Bedrock sends them."""

    def __init__(self, port):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        key = base64.b64encode(os.urandom(16))
        self.sock.sendall(b"GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                          b"Sec-WebSocket-Key: " + key + b"\r\nSec-WebSocket-Version: 13\r\n\r\n")
        response = b""
        while b"\r\n\r\n" not in response:
            response += self.sock.recv(1024)
        self.response = response.decode()
        self.key = key

    def recv_frame(self):
        b1, b2 = self._exact(2)
        assert not b2 & 0x80, "server frames are unmasked"
        length = b2 & 0x7F
        if length == 126:
            length = int.from_bytes(self._exact(2), "big")
        return b1, self._exact(length)

    def send(self, opcode, payload):
        mask = os.urandom(4)
        header = bytes([0x80 | opcode])
        header += bytes([0x80 | len(payload)]) if len(payload) < 126 else bytes([0x80 | 126]) + len(payload).to_bytes(2, "big")
        self.sock.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def _exact(self, n):
        data = b""
        while len(data) < n:
            data += self.sock.recv(n - len(data))
        return data


@pytest.fixture
def channel():
    ws = client_ws.WsChannel(port=0)
    yield ws
    ws.close()


def test_handshake_accepts_the_client_key(channel):
    game = FakeMinecraft(channel.port)
    assert channel.wait_connected(2)
    import hashlib
    expected = base64.b64encode(hashlib.sha1(game.key + client_ws.GUID).digest()).decode()
    assert "101 Switching Protocols" in game.response and f"Sec-WebSocket-Accept: {expected}" in game.response


def test_command_returns_the_response_with_the_same_request_id(channel):
    game = FakeMinecraft(channel.port)
    channel.wait_connected(2)
    result = {}
    thread = threading.Thread(target=lambda: result.update(body=channel.command("querytarget @s")))
    thread.start()
    opcode, payload = game.recv_frame()
    request = json.loads(payload)
    assert opcode == 0x81 and request["body"]["commandLine"] == "querytarget @s"
    # An unrelated event first, then a long response (16-bit length) with the matching request id.
    game.send(1, json.dumps({"header": {"messagePurpose": "event", "eventName": "PlayerMessage"}, "body": {"message": "hi"}}).encode())
    game.send(1, json.dumps({"header": {"requestId": request["header"]["requestId"], "messagePurpose": "commandResponse"},
                             "body": {"statusCode": 0, "statusMessage": "x" * 300}}).encode())
    thread.join(3)
    assert result["body"]["statusMessage"] == "x" * 300
    assert [event["body"]["message"] for event in channel.events()] == ["hi"]


def test_ping_is_answered_with_pong(channel):
    game = FakeMinecraft(channel.port)
    channel.wait_connected(2)
    game.send(9, b"beat")
    assert game.recv_frame() == (0x8A, b"beat")


def test_unanswered_command_times_out(channel):
    game = FakeMinecraft(channel.port)  # kept alive: a collected socket would close the connection
    channel.wait_connected(2)
    with pytest.raises(client_ws.ChannelError, match="no response"):
        channel.command("say hi", timeout=0.2)


def test_command_before_any_connection_is_refused(channel):
    with pytest.raises(client_ws.ChannelError, match="not connected"):
        channel.command("say hi", timeout=0.2)


def test_query_target_details_are_parsed():
    body = {"statusCode": 0, "details": '[{"position": {"x": 1.5, "y": -60, "z": 3}, "yRot": -140.1, "uniqueId": "u"}]'}
    assert client_ws.query_targets(body) == [{"position": {"x": 1.5, "y": -60, "z": 3}, "yRot": -140.1, "uniqueId": "u"}]
    assert client_ws.query_targets({"statusCode": -2147352576, "statusMessage": "No targets matched selector"}) == []


def test_score_is_read_from_a_players_list_message():
    message = "§aShowing 2 tracked objective(s) for riding:\n- mt_probe: 1 (mt_probe)\n- other: 7 (other)"
    assert client_ws.score({"statusCode": 0, "statusMessage": message}, "mt_probe") == 1
    assert client_ws.score({"statusCode": 0, "statusMessage": message}, "missing") is None
    assert client_ws.score({"statusCode": -1, "statusMessage": "No such player"}, "mt_probe") is None


# ---------- focus guard and chat detection (bedrock_linux) ----------

from scripts import bedrock_linux as linux  # noqa: E402


def fake_kwin(monkeypatch, window):
    """KWin prints the active window to the user journal; journalctl --grep returns that line."""
    printed = {}

    def run_kwin_script(work_dir, name, source):
        printed["nonce"] = source.split('print("', 1)[1].split(" ", 1)[0]

    def run(argv, **kwargs):
        assert argv[:2] == ["journalctl", "--user"]
        return subprocess.CompletedProcess(argv, 0, stdout=f"{printed['nonce']} {json.dumps(window)}\n", stderr="")

    monkeypatch.setattr(linux, "run_kwin_script", run_kwin_script)
    monkeypatch.setattr(linux.subprocess, "run", run)


import subprocess  # noqa: E402


def test_active_window_reads_the_kwin_report_from_the_journal(monkeypatch, tmp_path):
    fake_kwin(monkeypatch, {"caption": "Minecraft", "pid": 4242})
    assert linux.active_window(tmp_path) == {"caption": "Minecraft", "pid": 4242}


def test_focus_guard_passes_only_for_the_launched_minecraft_window(monkeypatch, tmp_path):
    monkeypatch.setattr(linux, "process_group", lambda pgid: [(4242, "mcpelauncher-cli"), (4100, "bwrap")])
    guard = linux.focus_guard(tmp_path, type("P", (), {"pid": 4000})())
    fake_kwin(monkeypatch, {"caption": "Minecraft", "pid": 4242})
    guard()
    for window in ({"caption": "Konsole", "pid": 4242}, {"caption": "Minecraft", "pid": 999}, None):
        fake_kwin(monkeypatch, window)
        with pytest.raises(linux_input.FocusLost):
            guard()


def test_losing_focus_to_the_claude_app_says_to_run_with_nothing_in_the_background(monkeypatch, tmp_path):
    monkeypatch.setattr(linux, "process_group", lambda pgid: [(4242, "mcpelauncher-cli")])
    guard = linux.focus_guard(tmp_path, type("P", (), {"pid": 4000})())
    fake_kwin(monkeypatch, {"caption": "Claude", "pid": 15227})
    with pytest.raises(linux_input.FocusLost, match="nothing in the background"):
        guard()
    fake_kwin(monkeypatch, {"caption": "Konsole", "pid": 77})
    with pytest.raises(linux_input.FocusLost) as lost:
        guard()
    assert "background" not in str(lost.value)


def test_chat_screen_is_recognised_by_its_grey_title_bar(tmp_path):
    from PIL import Image
    chat = Image.new("RGB", (900, 600), (60, 90, 40))
    chat.paste((189, 189, 189), (0, 22, 900, 62))
    game = Image.new("RGB", (900, 600), (142, 185, 253))
    chat.save(tmp_path / "chat.png")
    game.save(tmp_path / "game.png")
    assert linux.chat_open(tmp_path / "chat.png")
    assert not linux.chat_open(tmp_path / "game.png")


# ---------- Client Input Run checks (client_checks) ----------

from scripts import client_checks  # noqa: E402


def test_yaw_delta_takes_the_short_way_round():
    assert client_checks.yaw_delta(170, -170) == pytest.approx(20)
    assert client_checks.yaw_delta(-170, 170) == pytest.approx(-20)
    assert client_checks.yaw_delta(10, -50) == pytest.approx(-60)


ORIGINAL_OPTIONS = ("gfx_fov:70\nwebsockets_enabled:0\nwebsocket_encryption:1\n"
                    "keyboard_type_0_key.sneak:16\nkeyboard_type_1_key.sneak:16\n")


def test_run_options_enable_websockets_and_rebind_sneak_then_restore_them(tmp_path):
    options = tmp_path / "options.txt"
    options.write_text(ORIGINAL_OPTIONS)
    with client_checks.run_options(options, tmp_path / "backup"):
        assert options.read_text() == ("gfx_fov:70\nwebsockets_enabled:1\nwebsocket_encryption:0\n"
                                       "keyboard_type_0_key.sneak:75\nkeyboard_type_1_key.sneak:75\n")
        # The game rewrites options.txt when it closes; its other changes survive the restore.
        options.write_text(options.read_text().replace("gfx_fov:70", "gfx_fov:90"))
    assert options.read_text() == ORIGINAL_OPTIONS.replace("gfx_fov:70", "gfx_fov:90")
    assert (tmp_path / "backup/options.txt").read_text() == ORIGINAL_OPTIONS


def test_run_options_missing_from_the_file_are_added_then_removed(tmp_path):
    options = tmp_path / "options.txt"
    options.write_text("gfx_fov:70\n")
    with client_checks.run_options(options, tmp_path / "backup"):
        assert "websockets_enabled:1\n" in options.read_text() and "keyboard_type_0_key.sneak:75\n" in options.read_text()
    assert options.read_text() == "gfx_fov:70\n"


class FakeInput:
    def __init__(self):
        self.actions = []

    def tap(self, key, hold=0.05):
        self.actions.append(("tap", key))

    def type_text(self, text):
        self.actions.append(("type", text))

    def hold(self, keys, seconds, on_tick=None):
        self.actions.append(("hold", tuple(keys), seconds))
        if on_tick:
            on_tick()

    def move_mouse(self, dx, dy, steps=10, interval=0.02):
        self.actions.append(("mouse", dx, dy))


class FakeConnectChannel:
    port = 19131

    def __init__(self, connects):
        self.connects = connects

    def wait_connected(self, timeout):
        return self.connects


def test_connect_opens_chat_focuses_the_box_then_types_connect():
    keys = FakeInput()
    screens = iter([False, True, True])  # chat appears on the second capture, still open after Enter
    client_checks.connect_client(keys, FakeConnectChannel(True), chat_visible=lambda: next(screens),
                                 sleep=lambda s: None)
    assert keys.actions == [("tap", "/"), ("tap", "enter"), ("type", "connect 127.0.0.1:19131"), ("tap", "enter")]


def test_connect_types_nothing_when_the_chat_never_opens():
    keys = FakeInput()
    with pytest.raises(client_checks.ClientInputError, match="chat"):
        client_checks.connect_client(keys, FakeConnectChannel(True), chat_visible=lambda: False, sleep=lambda s: None,
                                     attempts=2)
    assert ("type", "connect 127.0.0.1:19131") not in keys.actions
    assert keys.actions.count(("tap", "/")) == 2


def test_on_windows_slash_opens_chat_with_the_box_focused_so_no_enter_comes_before_typing():
    # An Enter there would send the lone "/" and close the chat, and the typed text would act as controls.
    keys = FakeInput()
    screens = iter([False, True])
    client_checks.connect_client(keys, FakeConnectChannel(True), chat_visible=lambda: next(screens),
                                 sleep=lambda s: None, focus_with_enter=False)
    assert keys.actions == [("tap", "/"), ("type", "connect 127.0.0.1:19131"), ("tap", "enter")]


# ---------- Windows input (windows_input) ----------

from scripts import windows_input  # noqa: E402


class FakeUser32:
    def __init__(self):
        self.sent = []

    def SendInput(self, count, pointer, size):
        event = pointer._obj
        self.sent.append((event.type, event.u.ki.wScan, event.u.ki.dwFlags) if event.type == windows_input.INPUT_KEYBOARD
                         else (event.type, event.u.mi.dx, event.u.mi.dy, event.u.mi.dwFlags))
        return count


def test_windows_device_sends_linux_key_codes_as_scan_codes_and_skips_sync_events():
    user32 = FakeUser32()
    virtual = linux_input.VirtualInput(lambda: None, device=windows_input.SendInputDevice(user32),
                                       sleep=lambda s: None)
    virtual.tap("w")
    down, up = windows_input.KEYEVENTF_SCANCODE, windows_input.KEYEVENTF_SCANCODE | windows_input.KEYEVENTF_KEYUP
    assert user32.sent == [(windows_input.INPUT_KEYBOARD, 0x11, down), (windows_input.INPUT_KEYBOARD, 0x11, up)]


def test_windows_device_moves_the_mouse_relatively():
    user32 = FakeUser32()
    linux_input.VirtualInput(lambda: None, device=windows_input.SendInputDevice(user32),
                             sleep=lambda s: None).move_mouse(4, -2, steps=1)
    assert user32.sent == [(windows_input.INPUT_MOUSE, 4, 0, windows_input.MOUSEEVENTF_MOVE),
                           (windows_input.INPUT_MOUSE, 0, -2, windows_input.MOUSEEVENTF_MOVE)]


@pytest.mark.parametrize("window", [None, {"caption": "Claude", "pid": 7, "process": "claude.exe"},
                                    {"caption": "Minecraft", "pid": 8, "process": "code.exe"}])
def test_windows_focus_guard_stops_input_unless_minecraft_is_in_front(window):
    with pytest.raises(linux_input.FocusLost, match="not Minecraft"):
        windows_input.focus_guard(current=lambda: window)()


def test_windows_focus_guard_passes_for_minecraft_for_windows():
    windows_input.focus_guard(current=lambda: {"caption": "Minecraft", "pid": 9,
                                               "process": "minecraft.windows.exe"})()


class World:
    """A fake real-client world behind the channel: the truck turns with the held keys."""

    def __init__(self, turn_per_key=None, lost=0, riding_after_sneak=0, mouse_turns_truck=0.0, jump_back_on=True,
                 s_speed=-7.4, player_y_after_sneak=-60.0, player_xz_after_sneak=(0.5, -9.5), riding_in_drop=1,
                 fall_per_query=1.0, space_registers=True, summon_yaws=(), survives_kill=False, ticks_per_tap=4):
        self.truck = {"x": 0.5, "y": -60.0, "z": 3.5, "yaw": 0.0}
        self.truck_alive = True
        self.survives_kill = survives_kill
        # The facing each summoned truck keeps after the tp to +Z (the add-on keeps the facing it first saw).
        self.summon_yaws = list(summon_yaws)
        self.player_yaw = 0.0
        self.riding = 1
        self.lost = lost
        self.turn = turn_per_key or {"a": -40.0, "d": 40.0}
        self.riding_after_sneak = riding_after_sneak
        self.mouse_turns_truck = mouse_turns_truck
        self.jump_back_on = jump_back_on
        self.s_speed = s_speed  # blocks/s the truck moves along +Z while S is held (negative: reversing)
        self.player = {"x": 0.0, "y": -60.0, "z": 0.0}
        self.player_y_after_sneak = player_y_after_sneak
        # Where a Sneak out sets the player down; the default is the grass beside sneak_exits_afloat's pool.
        self.player_xz_after_sneak = player_xz_after_sneak
        self.space_registers = space_registers  # whether the probe sees Space while it is held
        self.held = ()
        self.riding_in_drop = riding_in_drop  # seat after Sneak while the truck falls (1: the add-on reseats)
        # Once its floor is removed, a raised truck falls this far between one querytarget and the next.
        self.fall_per_query = fall_per_query
        self.falling = False
        self.commands = []
        # (blake:wheel_speed, blake:wheels_locked) while these keys are held.
        self.wheels = lambda held: {("s",): (-27, 0), ("space",): (20, 1), ("w",): (36, 0)}.get(held, (0, 0))
        # Ticks since the truck landed (-1 in the air): a drop lands on the second look; each key tap takes ticks_per_tap.
        self.grounded = 100
        self.ticks_per_tap = ticks_per_tap

    def command(self, line, timeout=5.0):
        self.commands.append(line)
        if line.startswith("summon "):
            _, _, x, y, z = line.split()
            self.truck.update(x=float(x), y=float(y), z=float(z), yaw=self.summon_yaws.pop(0) if self.summon_yaws else 0.0)
            self.truck_alive = True
        if line.startswith("ride @s start_riding"):
            self.riding = 1
        if line.startswith("kill @e[type=blake:monster_truck]") and not self.survives_kill:
            self.truck_alive = False
        if line.startswith("fill") and line.endswith(" air") and self.truck["y"] > -60:
            self.falling = True
            self.grounded = -2
        if line == "scoreboard players list grounded":
            self.grounded += self.grounded < 0
            return {"statusCode": 0, "statusMessage": f"- mt_probe: {self.grounded} (mt_probe)"}
        if line.startswith("querytarget @e"):
            if not self.truck_alive:
                return {"statusCode": -2147352576, "statusMessage": "No targets matched selector"}
            t = self.truck
            if self.falling:
                t["y"] = max(-60.0, t["y"] - self.fall_per_query)
                self.falling = t["y"] > -60
            return {"statusCode": 0, "details": json.dumps([{"position": {"x": t["x"], "y": t["y"], "z": t["z"]}, "yRot": t["yaw"]}])}
        if line.startswith("querytarget @s"):
            eyes = {**self.player, "y": self.player["y"] + client_checks.PLAYER_EYE_HEIGHT}
            return {"statusCode": 0, "details": json.dumps([{"position": eyes, "yRot": self.player_yaw}])}
        if line == "scoreboard players list riding":
            return {"statusCode": 0, "statusMessage": f"- mt_probe: {self.riding} (mt_probe)"}
        if line == "inputpermission query @s jump enabled":
            # The client answers a query with a state: status 0 only when the player is in that state.
            return {"statusCode": 0 if self.jump_back_on else -2147352576, "statusMessage": "<Jump>: 0 enabled"}
        if line == "scoreboard players list lost":
            return {"statusCode": 0, "statusMessage": f"- mt_probe: {self.lost} (mt_probe)"}
        if line == "scoreboard players list jump":
            jump = int(self.space_registers and "space" in self.held)
            return {"statusCode": 0, "statusMessage": f"- mt_probe: {jump} (mt_probe)"}
        if line in ("scoreboard players list wheel_speed", "scoreboard players list wheels_locked"):
            value = self.wheels(self.held)[line.endswith("locked")]
            return {"statusCode": 0, "statusMessage": f"- mt_probe: {value} (mt_probe)"}
        if line in ("scoreboard players list sneaking", "scoreboard players list sneak_button"):
            return {"statusCode": 0, "statusMessage": "- mt_probe: 0 (mt_probe)"}
        return {"statusCode": 0, "statusMessage": "ok"}


class WorldInput(FakeInput):
    def __init__(self, world):
        super().__init__()
        self.world = world

    def tap(self, key, hold=0.05):
        super().tap(key, hold)
        world = self.world
        if key == client_checks.SNEAK_KEY:
            world.falling = False
            world.grounded += world.ticks_per_tap
            if world.riding:
                after = world.riding_after_sneak
                world.riding = after.pop(0) if isinstance(after, list) else after

    def hold(self, keys, seconds, on_tick=None):
        """The world moves in 0.1 s steps; on_tick sees it before each step and may end the hold."""
        self.actions.append(("hold", tuple(keys), seconds))
        world = self.world
        if client_checks.SNEAK_KEY in keys:
            # riding_after_sneak: one seat for every Sneak, or a list with the seat after each Sneak in turn.
            after = world.riding_after_sneak
            world.sneak_result = after.pop(0) if isinstance(after, list) else after
        world.held = tuple(keys)
        try:
            for _ in range(max(1, round(seconds / 0.1))):
                if on_tick and on_tick():
                    break
                self.step(keys, min(0.1, seconds))
        finally:
            world.held = ()

    def step(self, keys, seconds):
        world, truck = self.world, self.world.truck
        if "w" in keys and "space" not in keys:
            truck["z"] += 1.1 * 20 * seconds
        if "s" in keys:
            truck["z"] += world.s_speed * seconds
        for key in keys:
            truck["yaw"] += world.turn.get(key, 0.0) * seconds
        airborne = world.falling
        if client_checks.SNEAK_KEY in keys:
            world.riding = world.riding_in_drop if airborne else world.sneak_result
            if world.riding == 0:
                x, z = world.player_xz_after_sneak
                world.player.update(x=x, y=world.player_y_after_sneak, z=z)

    def move_mouse(self, dx, dy, steps=10, interval=0.02):
        super().move_mouse(dx, dy, steps, interval)
        self.world.player_yaw += dx / 10
        self.world.truck["yaw"] += self.world.mouse_turns_truck


def run_check(name, world):
    ctx = client_checks.Context(world, WorldInput(world), base=(0, -60, 0), sleep=lambda s: None)
    return client_checks.CHECKS[name](ctx)


# Where the add-on sets a Sneak exit from the Driver Seat down: 1.8 blocks out of the truck's left door, 0.15 ahead
# of its middle, for fresh_truck's truck at (0.5, 3.5) facing +Z (landing.js findDoorLanding).
DRIVER_DOOR = (2.3, 3.65)


def test_trace_samples_every_probe_score_while_keys_are_held():
    world = World(player_xz_after_sneak=DRIVER_DOOR)
    ctx = client_checks.Context(world, WorldInput(world), base=(0, -60, 0), sleep=lambda s: None, trace=True)
    client_checks.CHECKS["sneak_dismounts"](ctx)
    assert ctx.samples, "a traced hold records probe samples"
    sample = ctx.samples[0]
    assert sample["keys"] == [client_checks.SNEAK_KEY]
    assert {name: sample[name] for name in client_checks.TRACE_SCORES} == \
        {"riding": 1, "lost": 0, "sneaking": 0, "sneak_button": 0, "jump": 0}


def test_without_trace_holds_record_nothing():
    world = World(player_xz_after_sneak=DRIVER_DOOR)
    ctx = client_checks.Context(world, WorldInput(world), base=(0, -60, 0), sleep=lambda s: None)
    client_checks.CHECKS["sneak_dismounts"](ctx)
    assert ctx.samples == []


def test_a_must_turn_left_and_d_right():
    assert run_check("a_turns_left", World())
    with pytest.raises(client_checks.CheckFailed, match="A turned the truck \\+"):
        run_check("a_turns_left", World(turn_per_key={"a": 40.0, "d": -40.0}))
    with pytest.raises(client_checks.CheckFailed, match="D turned"):
        run_check("d_turns_right", World(turn_per_key={"a": 40.0, "d": -40.0}))


def test_space_fails_if_the_rider_left_the_seat_for_even_one_tick():
    assert run_check("space_keeps_rider", World())
    with pytest.raises(client_checks.CheckFailed, match="out of the seat for 2 ticks"):
        run_check("space_keeps_rider", World(lost=2))


def test_sneak_must_dismount():
    assert run_check("sneak_dismounts", World(riding_after_sneak=0, player_xz_after_sneak=DRIVER_DOOR))
    with pytest.raises(client_checks.CheckFailed, match="still in seat 1"):
        run_check("sneak_dismounts", World(riding_after_sneak=1))
    with pytest.raises(client_checks.CheckFailed, match="Jump is still off"):
        run_check("sneak_dismounts", World(riding_after_sneak=0, jump_back_on=False, player_xz_after_sneak=DRIVER_DOOR))


def test_sneak_must_set_the_driver_down_beside_the_drivers_door():
    assert "+1.80 blocks out of the driver's door and +0.15 ahead" in \
        run_check("sneak_dismounts", World(player_xz_after_sneak=DRIVER_DOOR))
    for xz, where in [((-1.3, 3.65), r"-1\.80 blocks out of the driver's door and \+0\.15 ahead"),  # passenger door
                      ((5.0, 3.65), r"\+4\.50 blocks out"),  # too far out
                      ((2.3, 6.5), r"\+3\.00 ahead")]:  # level with the front wheels, not the cab
        with pytest.raises(client_checks.CheckFailed, match=f"{where}.*not beside the driver's door"):
            run_check("sneak_dismounts", World(player_xz_after_sneak=xz))
    with pytest.raises(client_checks.CheckFailed, match=r"\+3\.00 blocks off the floor"):  # on the roof
        run_check("sneak_dismounts", World(player_xz_after_sneak=DRIVER_DOOR, player_y_after_sneak=-57.0))


def test_sneak_with_space_held_must_dismount():
    assert run_check("space_sneak_exits", World(riding_after_sneak=0))
    with pytest.raises(client_checks.CheckFailed, match="still in seat 1"):
        run_check("space_sneak_exits", World(riding_after_sneak=1))
    with pytest.raises(client_checks.CheckFailed, match="never saw Space held"):
        run_check("space_sneak_exits", World(riding_after_sneak=0, space_registers=False))


def test_s_must_brake_then_reverse_in_a_straight_line():
    assert run_check("s_brakes_and_reverses", World())
    with pytest.raises(client_checks.CheckFailed, match="S moved the truck"):
        run_check("s_brakes_and_reverses", World(s_speed=0.0))
    with pytest.raises(client_checks.CheckFailed, match="turned"):
        run_check("s_brakes_and_reverses", World(turn_per_key={"s": 20.0}))


def test_sneak_afloat_must_set_the_player_down_out_of_the_liquid():
    world = World()
    assert run_check("sneak_exits_afloat", world)
    assert any(line.startswith("fill") and line.endswith("water") for line in world.commands), "a pool is built"
    with pytest.raises(client_checks.CheckFailed, match="still in seat 1"):
        run_check("sneak_exits_afloat", World(riding_after_sneak=1))
    with pytest.raises(client_checks.CheckFailed, match="dropped into the water"):
        run_check("sneak_exits_afloat", World(player_y_after_sneak=-61.0))
    with pytest.raises(client_checks.CheckFailed, match="0.0 blocks from the truck"):
        run_check("sneak_exits_afloat", World(player_xz_after_sneak=(0.5, -6.5)))  # on the roof
    with pytest.raises(client_checks.CheckFailed, match="6.5 blocks from the truck"):
        run_check("sneak_exits_afloat", World(player_xz_after_sneak=(0.5, 0.0)))  # back at the start


def test_focus_is_taken_before_the_first_key_with_a_few_activation_attempts():
    calls = {"activate": 0, "guard": 0}

    def guard():
        calls["guard"] += 1
        if calls["guard"] < 3:
            raise linux_input.FocusLost("Claude is active")

    client_checks.take_focus(lambda: calls.__setitem__("activate", calls["activate"] + 1), guard, sleep=lambda s: None)
    assert calls == {"activate": 3, "guard": 3}


def test_a_desktop_that_never_gives_minecraft_focus_blocks_the_run():
    def guard():
        raise linux_input.FocusLost("Claude is active")

    with pytest.raises(client_checks.ClientInputError, match="leave the desktop idle"):
        client_checks.take_focus(lambda: None, guard, attempts=2, sleep=lambda s: None)


def test_a_diag_file_supplies_its_own_checks(tmp_path):
    diag = tmp_path / "probe_this.py"
    diag.write_text("from scripts import client_checks as cc\n"
                    "def measure(ctx):\n    return 'measured ' + cc.SNEAK_KEY\n"
                    "def other(ctx):\n    return 'other'\n"
                    "CHECKS = {'measure': measure, 'other': other}\n")
    checks = client_checks.load_diag(diag)
    assert list(checks) == ["measure", "other"]
    assert checks["measure"](None) == "measured k"
    assert client_checks.select_checks("other", checks) == ["other"]
    with pytest.raises(client_checks.SetupError, match="Unknown client check"):
        client_checks.select_checks("w_drives", checks)


def test_a_diag_file_without_checks_is_refused(tmp_path):
    diag = tmp_path / "empty.py"
    diag.write_text("x = 1\n")
    with pytest.raises(client_checks.SetupError, match="CHECKS"):
        client_checks.load_diag(diag)


def test_sneak_during_a_drop_keeps_the_rider_until_landing_then_exits():
    world = World()
    assert run_check("sneak_during_drop", world)
    fills = [line for line in world.commands if line.startswith("fill")]
    assert fills[0].endswith(" stone") and fills[1:] and all(f.endswith(" air") for f in fills[1:]), \
        "the platform is built, then removed"
    with pytest.raises(client_checks.CheckFailed, match="during the drop.*out of the seat"):
        run_check("sneak_during_drop", World(riding_in_drop=0))
    with pytest.raises(client_checks.CheckFailed, match="after landing, Sneak left the player in seat 1"):
        run_check("sneak_during_drop", World(riding_after_sneak=1))
    assert run_check("sneak_during_drop", World(lost=1)), "the reseat's one tick out"
    with pytest.raises(client_checks.CheckFailed, match="out of the seat for 2 ticks"):
        run_check("sneak_during_drop", World(lost=2))
    with pytest.raises(client_checks.CheckFailed, match="never started to fall"):
        run_check("sneak_during_drop", World(fall_per_query=0.0))
    with pytest.raises(client_checks.CheckFailed, match="still in the air"):
        run_check("sneak_during_drop", World(fall_per_query=20.0))


def test_sneak_over_lava_with_no_land_in_reach_keeps_the_rider_seated():
    world = World(riding_after_sneak=[1, 0])
    assert run_check("sneak_stays_seated_over_lava", world)
    fills = [line for line in world.commands if line.startswith("fill")]
    assert any(line.endswith(" lava") for line in fills), "a lava pool is built"
    assert not fills[-1].endswith(" lava"), "the pool is filled in again"
    with pytest.raises(client_checks.CheckFailed, match="over lava.*put the player out"):
        run_check("sneak_stays_seated_over_lava", World(riding_after_sneak=[0, 0]))


def test_sneak_over_lava_is_controlled_by_a_sneak_that_lands_once_dry_land_is_in_reach():
    with pytest.raises(client_checks.CheckFailed, match="never have reached the game"):
        run_check("sneak_stays_seated_over_lava", World(riding_after_sneak=[1, 1]))


def test_sneak_after_a_splash_must_get_the_player_out_onto_land_in_reach():
    # Land in reach is 3 blocks to the side of the truck, which floats at (-16.5, -2.5).
    world = World(player_xz_after_sneak=(-12.5, -2.5))
    assert run_check("sneak_after_splash", world)
    fills = [line for line in world.commands if line.startswith("fill")]
    assert any(line.endswith(" water") for line in fills) and not fills[-1].endswith(" water"), "the pool is filled in again"
    for after, where in [([1, 1], "with no land in reach"), ([0, 1], "with land 3 blocks away")]:
        with pytest.raises(client_checks.CheckFailed, match=f"{where}, Sneak left the player in seat 1"):
            run_check("sneak_after_splash", World(riding_after_sneak=after, player_xz_after_sneak=(-12.5, -2.5)))
    with pytest.raises(client_checks.CheckFailed, match="blocks from the land in reach"):
        run_check("sneak_after_splash", World(player_xz_after_sneak=(-16.5, -2.5), player_y_after_sneak=-61.0))


def test_sneak_after_a_small_step_must_work_from_the_landing_on():
    assert "one Sneak within 4 ticks" in run_check("sneak_after_small_step", World())
    with pytest.raises(client_checks.CheckFailed, match="one Sneak .* in seat 1, 5 presses .* in seat 0"):
        run_check("sneak_after_small_step", World(riding_after_sneak=[1, 0]))
    with pytest.raises(client_checks.CheckFailed, match="one Sneak .* in seat 0, 5 presses .* in seat 1"):
        run_check("sneak_after_small_step", World(riding_after_sneak=[0] + [1] * 8))
    with pytest.raises(client_checks.CheckFailed, match="proves nothing"):
        run_check("sneak_after_small_step", World(ticks_per_tap=9))


def test_wheel_views_must_show_the_truck_with_the_wheels_sent_as_they_should_roll(monkeypatch):
    def run(wheels=None, paint=0.05):
        world = World()
        world.wheels = wheels or world.wheels
        monkeypatch.setattr(client_checks, "red_share", lambda shot: paint() if callable(paint) else paint)
        shots = []
        ctx = client_checks.Context(world, WorldInput(world), base=(0, -60, 0), sleep=lambda s: None,
                                    capture=lambda name: shots.append(name) or name)
        return client_checks.CHECKS["wheel_views"](ctx), shots

    detail, shots = run()
    assert "-27" in detail and "wheels/reversing_1" in shots and "wheels/braking_on_space_1" in shots
    with pytest.raises(client_checks.CheckFailed, match="reversing, the wheels were not sent as rolling backward"):
        run(lambda held: (27, 0) if held else (0, 0))
    with pytest.raises(client_checks.CheckFailed, match="rear wheels were not sent as locked"):
        run(lambda held: {("s",): (-27, 0), ("space",): (20, 0)}.get(held, (0, 0)))
    with pytest.raises(client_checks.CheckFailed, match="no shot shows the truck"):
        run(paint=0.0)
    paints = iter([0.0, 0.0, 0.0])
    assert run(paint=lambda: next(paints, 0.05)), "a run that shows no truck is done again"
    with pytest.raises(client_checks.CheckFailed, match="at rest the wheels still turn 5"):
        run(lambda held: {("s",): (-27, 0), ("space",): (20, 1)}.get(held, (5, 0)))


def test_palette_screenshots_paint_each_color_and_capture_it(tmp_path, monkeypatch):
    world = World()
    shots = []
    rendered = palette_shots(tmp_path, client_checks.PALETTE)
    monkeypatch.setattr(client_checks, "judge_palette", lambda shots: judge_palette(shots, min_paint_pixels=100))
    ctx = client_checks.Context(world, WorldInput(world), base=(0, -60, 0), sleep=lambda s: None,
                                capture=lambda name: shots.append(name) or rendered[name.split("/")[1]])
    detail = client_checks.CHECKS["palette_screenshots"](ctx)
    assert len(client_checks.PALETTE) == 16 and client_checks.PALETTE[0] == "red"
    assert shots == [f"palette/{color}" for color in client_checks.PALETTE]
    painted = [line.split()[-1] for line in world.commands if line.startswith("event entity")]
    assert painted == [f"blake:paint_{color}" for color in client_checks.PALETTE]
    assert "16" in detail


def test_palette_screenshots_fail_when_a_color_shows_the_wrong_paint(tmp_path, monkeypatch):
    world = World()
    rendered = palette_shots(tmp_path, client_checks.PALETTE, painted={"lime": "green"})
    monkeypatch.setattr(client_checks, "judge_palette", lambda shots: judge_palette(shots, min_paint_pixels=100))
    ctx = client_checks.Context(world, WorldInput(world), base=(0, -60, 0), sleep=lambda s: None,
                                capture=lambda name: rendered[name.split("/")[1]])
    with pytest.raises(client_checks.CheckFailed, match="lime shot looks green"):
        client_checks.CHECKS["palette_screenshots"](ctx)


def test_palette_screenshots_fail_when_a_paint_event_is_refused():
    class Refusing(World):
        def command(self, line, timeout=5.0):
            if line.endswith("blake:paint_cyan"):
                return {"statusCode": -1, "statusMessage": "no such event"}
            return super().command(line, timeout)
    world = Refusing()
    ctx = client_checks.Context(world, WorldInput(world), base=(0, -60, 0), sleep=lambda s: None,
                                capture=lambda name: name)
    with pytest.raises(client_checks.CheckFailed, match="cyan"):
        client_checks.CHECKS["palette_screenshots"](ctx)


def test_a_truck_left_facing_away_from_plus_z_is_summoned_again():
    world = World(summon_yaws=[63.0])
    assert run_check("s_brakes_and_reverses", world)
    assert sum(line.startswith("summon ") for line in world.commands) == 2


def test_trucks_that_never_face_plus_z_stop_the_run():
    with pytest.raises(client_checks.ClientInputError, match="facing 63.0"):
        run_check("w_drives", World(summon_yaws=[63.0] * 3))


def test_old_trucks_die_behind_the_start_out_of_shot():
    world = World(summon_yaws=[63.0])
    assert run_check("w_drives", world)
    kills = [i for i, line in enumerate(world.commands) if line.startswith("kill @e[type=blake:monster_truck]")]
    assert len(kills) == 2  # the one before the first summon, and the one after the truck that faced 63 degrees
    for i in kills:
        moved = world.commands[i - 1].split()
        assert moved[:2] == ["tp", "@e[type=blake:monster_truck]"] and float(moved[4]) < 0, world.commands[i - 1]


def test_a_truck_that_outlives_kill_stops_the_run():
    with pytest.raises(client_checks.ClientInputError, match="1 trucks outlived /kill"):
        run_check("w_drives", World(survives_kill=True))
