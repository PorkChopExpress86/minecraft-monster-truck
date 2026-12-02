"""Real-client screenshots are judged by machine: showcase frames must show trucks, palette shots their paint."""
import subprocess

import pytest

from frames import loading_frame, palette_shots, truck_frame
from scripts import bedrock_linux as linux
from scripts import screenshot_judge as judge
from scripts.client_checks import PALETTE


def test_a_showcase_frame_shows_trucks_and_a_loading_screen_does_not(tmp_path):
    assert judge.shows_trucks(truck_frame(tmp_path / "truck.png"))
    assert not judge.shows_trucks(loading_frame(tmp_path / "loading.png"))


def test_palette_shots_that_show_their_own_paint_pass(tmp_path):
    assert judge.judge_palette(palette_shots(tmp_path, PALETTE), min_paint_pixels=100) == []


@pytest.mark.parametrize("painted,named", [({"blue": "red"}, "blue shot looks red"),
                                           ({"pink": "magenta", "magenta": "pink"}, "pink shot looks magenta")])
def test_a_shot_showing_another_colors_paint_fails(tmp_path, painted, named):
    problems = judge.judge_palette(palette_shots(tmp_path, PALETTE, painted), min_paint_pixels=100)
    assert any(named in problem for problem in problems)


def test_palette_shots_with_no_visible_paint_fail(tmp_path):
    shots = {color: loading_frame(tmp_path / color / "minecraft.png") for color in PALETTE}
    assert "not visible" in judge.judge_palette(shots)[0]


def test_capture_refuses_while_another_window_is_active(monkeypatch, tmp_path):
    class Process:
        pid = 4242
    monkeypatch.setattr(linux, "activate_window", lambda work_dir: None)
    monkeypatch.setattr(linux, "active_window", lambda work_dir: {"caption": "Visual Studio Code", "pid": 7})
    monkeypatch.setattr(linux, "process_group", lambda pgid: [(4243, "mcpelauncher-cli")])
    monkeypatch.setattr(linux.subprocess, "run", lambda *a, **k: pytest.fail("spectacle must not run"))
    with pytest.raises(linux.ClientError, match="no screenshot: active window is .*Visual Studio Code"):
        linux.capture(tmp_path, Process())
    assert not (tmp_path / "minecraft.png").exists()


def test_capture_saves_the_launched_minecraft_window(monkeypatch, tmp_path):
    class Process:
        pid = 4242
    monkeypatch.setattr(linux, "activate_window", lambda work_dir: None)
    monkeypatch.setattr(linux, "active_window", lambda work_dir: {"caption": "Minecraft", "pid": 4243})
    monkeypatch.setattr(linux, "process_group", lambda pgid: [(4243, "mcpelauncher-cli")])
    monkeypatch.setattr(linux.subprocess, "run",
                        lambda argv, **k: truck_frame(tmp_path / "minecraft.png") and subprocess.CompletedProcess(argv, 0))
    assert linux.capture(tmp_path, Process()) == str(tmp_path / "minecraft.png")

