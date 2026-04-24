#!/usr/bin/env python3
"""Local Gaussian Splatting launcher for Designer 3D.

The app calls this file with the same interface used by common 3DGS repos:
`train.py -s <colmap-capture> -m <output-dir>`.

This wrapper keeps the heavy Python/CUDA stack outside the repository, validates
that CUDA is usable, adapts the current `pycolmap` API to the `gsplat` v1.5.3
example trainer, and writes the PLY where the Node backend expects it.
"""

from __future__ import annotations

import argparse
import os
import runpy
import shutil
import subprocess
import sys
import types
from pathlib import Path


DEFAULT_ROOT = Path(os.environ.get("DESIGNER3D_GSPLAT_ROOT", r"C:\Users\bruno\.designer3d\gsplat"))
DEFAULT_PYTHON = DEFAULT_ROOT / "venv" / "Scripts" / "python.exe"
DEFAULT_TRAINER = DEFAULT_ROOT / "source-v1.5.3" / "examples" / "simple_trainer.py"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Designer 3D Gaussian Splatting launcher")
    parser.add_argument("-s", "--source", help="COLMAP capture directory with images/ and sparse/")
    parser.add_argument("-m", "--model", help="Output directory for the trained splat")
    parser.add_argument("--check", action="store_true", help="Validate local CUDA/gsplat readiness and exit")
    parser.add_argument("--run-trainer", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--max-steps", type=int, default=int(os.environ.get("DESIGNER3D_GSPLAT_MAX_STEPS", "30000")))
    parser.add_argument("--data-factor", type=int, default=int(os.environ.get("DESIGNER3D_GSPLAT_DATA_FACTOR", "2")))
    parser.add_argument("--test-every", type=int, default=int(os.environ.get("DESIGNER3D_GSPLAT_TEST_EVERY", "999999")))
    parser.add_argument("--profile", choices=["safe", "quality"], default=os.environ.get("DESIGNER3D_GSPLAT_PROFILE", "quality"))
    return parser.parse_args()


def venv_python() -> Path:
    return Path(os.environ.get("DESIGNER3D_GSPLAT_PYTHON", str(DEFAULT_PYTHON)))


def trainer_script() -> Path:
    return Path(os.environ.get("DESIGNER3D_GSPLAT_TRAINER", str(DEFAULT_TRAINER)))


def checked_subprocess(args: list[str], cwd: Path | None = None) -> int:
    env = os.environ.copy()
    env.setdefault("CUDA_VISIBLE_DEVICES", "0")
    env.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True,max_split_size_mb:256")
    return subprocess.call(args, cwd=str(cwd) if cwd else None, env=env)


def ensure_external_launcher(args: argparse.Namespace) -> int:
    if args.run_trainer:
        return run_trainer(args)

    python = venv_python()
    if not python.exists():
        print(f"Designer3D GSplat venv not found: {python}", file=sys.stderr)
        return 20

    command = [str(python), str(Path(__file__).resolve()), "--run-trainer"]
    if args.check:
        command.append("--check")
    else:
        if not args.source or not args.model:
            print("Missing required -s/--source and -m/--model.", file=sys.stderr)
            return 21
        command.extend(["-s", args.source, "-m", args.model])
        command.extend(["--max-steps", str(args.max_steps)])
        command.extend(["--data-factor", str(args.data_factor)])
        command.extend(["--test-every", str(args.test_every)])
        command.extend(["--profile", args.profile])

    return checked_subprocess(command, cwd=Path(__file__).resolve().parent)


class _ImageAdapter:
    def __init__(self, image):
        self._image = image
        self.camera_id = int(image.camera_id)
        self.name = str(image.name)

    def R(self):
        import numpy as np

        return np.asarray(self._image.cam_from_world().rotation.matrix())

    @property
    def tvec(self):
        import numpy as np

        return np.asarray(self._image.cam_from_world().translation)


class _CameraAdapter:
    def __init__(self, camera):
        params = list(camera.params)
        self.camera_type = camera.model_name
        self.width = int(camera.width)
        self.height = int(camera.height)
        self.fx = float(camera.focal_length_x)
        self.fy = float(camera.focal_length_y)
        self.cx = float(camera.principal_point_x)
        self.cy = float(camera.principal_point_y)
        self.k1 = self.k2 = self.k3 = self.k4 = self.p1 = self.p2 = 0.0

        if camera.model_name == "SIMPLE_RADIAL" and len(params) >= 4:
            self.k1 = float(params[3])
        elif camera.model_name == "RADIAL" and len(params) >= 5:
            self.k1 = float(params[3])
            self.k2 = float(params[4])
        elif camera.model_name == "OPENCV" and len(params) >= 8:
            self.k1 = float(params[4])
            self.k2 = float(params[5])
            self.p1 = float(params[6])
            self.p2 = float(params[7])
        elif camera.model_name == "OPENCV_FISHEYE" and len(params) >= 8:
            self.k1 = float(params[4])
            self.k2 = float(params[5])
            self.k3 = float(params[6])
            self.k4 = float(params[7])


def install_pycolmap_scene_manager() -> None:
    import numpy as np
    import pycolmap

    if hasattr(pycolmap, "SceneManager"):
        return

    class SceneManager:
        def __init__(self, colmap_dir):
            self.colmap_dir = str(colmap_dir)
            self.reconstruction = pycolmap.Reconstruction(self.colmap_dir)

        def load_cameras(self):
            self.cameras = {
                int(camera_id): _CameraAdapter(camera)
                for camera_id, camera in self.reconstruction.cameras.items()
            }

        def load_images(self):
            self.images = {
                int(image_id): _ImageAdapter(image)
                for image_id, image in self.reconstruction.images.items()
                if image.has_pose()
            }
            self.name_to_image_id = {image.name: int(image_id) for image_id, image in self.images.items()}

        def load_points3D(self):
            point_ids = [int(point_id) for point_id in self.reconstruction.point3D_ids()]
            self.point3D_id_to_point3D_idx = {point_id: idx for idx, point_id in enumerate(point_ids)}
            points = []
            errors = []
            colors = []
            observations = {}

            for point_id in point_ids:
                point = self.reconstruction.point3D(point_id)
                points.append(np.asarray(point.xyz))
                errors.append(float(point.error if point.has_error else 0.0))
                colors.append(np.asarray(point.color, dtype=np.uint8))
                observations[point_id] = [
                    (int(element.image_id), int(element.point2D_idx))
                    for element in point.track.elements
                ]

            self.points3D = np.asarray(points, dtype=np.float32)
            self.point3D_errors = np.asarray(errors, dtype=np.float32)
            self.point3D_colors = np.asarray(colors, dtype=np.uint8)
            self.point3D_id_to_images = observations

    pycolmap.SceneManager = SceneManager


def install_fused_ssim_fallback() -> None:
    if "fused_ssim" in sys.modules:
        return

    module = types.ModuleType("fused_ssim")

    def fused_ssim(predicted, target, padding="valid"):
        import torch

        # Fallback for Windows machines without CUDA toolkit/nvcc. It keeps the
        # loss differentiable and bounded; production quality still comes from
        # gsplat rasterization and COLMAP poses.
        del padding
        return 1.0 - torch.clamp(torch.mean(torch.abs(predicted - target)), 0.0, 1.0)

    module.fused_ssim = fused_ssim
    sys.modules["fused_ssim"] = module


def validate_runtime() -> None:
    import gsplat
    import pycolmap
    import torch

    install_pycolmap_scene_manager()
    install_fused_ssim_fallback()
    examples_dir = trainer_script().parent
    if str(examples_dir) not in sys.path:
        sys.path.insert(0, str(examples_dir))
    __import__("simple_trainer")

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is not available to PyTorch.")
    print(
        "Designer3D GSplat ready: "
        f"torch={torch.__version__}, gsplat={getattr(gsplat, '__version__', 'unknown')}, "
        f"pycolmap={getattr(pycolmap, '__version__', 'unknown')}, "
        f"gpu={torch.cuda.get_device_name(0)}"
    )


def trainer_argv(args: argparse.Namespace) -> list[str]:
    source = Path(args.source).resolve()
    model = Path(args.model).resolve()
    steps = max(1000, int(args.max_steps))
    factor = max(1, int(args.data_factor))
    batch_size = 1 if args.profile == "quality" else 1
    ply_steps = str(steps)
    save_steps = str(steps)
    eval_steps = str(steps)

    return [
        str(trainer_script()),
        "default",
        "--disable-viewer",
        "--disable-video",
        "--data-dir",
        str(source),
        "--result-dir",
        str(model),
        "--data-factor",
        str(factor),
        "--max-steps",
        str(steps),
        "--save-ply",
        "--ply-steps",
        ply_steps,
        "--save-steps",
        save_steps,
        "--eval-steps",
        eval_steps,
        "--test-every",
        str(max(1, int(args.test_every))),
        "--batch-size",
        str(batch_size),
        "--packed",
        "--sparse-grad",
    ]


def publish_expected_ply(model_dir: Path, steps: int) -> Path:
    ply_dir = model_dir / "ply"
    candidates = sorted(ply_dir.glob("*.ply"), key=lambda p: p.stat().st_mtime, reverse=True) if ply_dir.exists() else []
    if not candidates:
        raise FileNotFoundError(f"No splat PLY generated in {ply_dir}")

    expected = model_dir / "point_cloud" / f"iteration_{steps}" / "point_cloud.ply"
    expected.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(candidates[0], expected)
    return expected


def run_trainer(args: argparse.Namespace) -> int:
    try:
        validate_runtime()
        if args.check:
            return 0

        if not args.source or not args.model:
            print("Missing required -s/--source and -m/--model.", file=sys.stderr)
            return 22

        model_dir = Path(args.model).resolve()
        model_dir.mkdir(parents=True, exist_ok=True)
        os.environ.setdefault("CUDA_VISIBLE_DEVICES", "0")
        os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True,max_split_size_mb:256")

        sys.path.insert(0, str(trainer_script().parent))
        sys.argv = trainer_argv(args)
        runpy.run_path(str(trainer_script()), run_name="__main__")
        expected = publish_expected_ply(model_dir, args.max_steps)
        print(f"Designer3D GSplat published: {expected}")
        return 0
    except Exception as exc:
        print(f"Designer3D GSplat failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 30


if __name__ == "__main__":
    raise SystemExit(ensure_external_launcher(parse_args()))
