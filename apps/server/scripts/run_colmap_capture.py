import argparse
import json
import os
import shutil
import sys
from pathlib import Path

import pycolmap


SUPPORTED_EXTENSIONS = {".jpg", ".jpeg", ".png"}

MAX_EXTRACTION_THREADS = 12
MAX_MATCHING_THREADS = 12
MAX_MAPPING_THREADS = 12
INTERIOR_CHUNK_MIN_REGISTERED_RATIO = 0.70
INTERIOR_CHUNK_MIN_POINT_COUNT = 2000
INTERIOR_CHUNK_MAX_REPROJECTION_ERROR = 1.5
INTERIOR_SALVAGE_MIN_REGISTERED_RATIO = 0.42
INTERIOR_SALVAGE_MIN_POINT_COUNT = 1500
INTERIOR_SALVAGE_MAX_REPROJECTION_ERROR = 1.6
ENABLE_TRANSITIVE_MATCHING = os.environ.get("DESIGNER3D_ENABLE_TRANSITIVE_MATCHING", "1") != "0"
MAX_TRANSITIVE_MATCHING_IMAGES = 128
MAX_EXHAUSTIVE_REFINEMENT_IMAGES = 48

# ---------------------------------------------------------------------------
# Per-scene configuration
# ---------------------------------------------------------------------------
SCENE_CONFIG = {
    "object": {
        # Orbital capture – all images see the same subject from different angles
        "max_image_size": 3200,
        "min_model_size": 3,
        "block_size": 50,
        "use_sequential": False,
        "sequential_overlap": 0,
        "loop_detection": False,
        "quadratic_overlap": False,
        "max_reg_trials": 5,
        "init_max_reg_trials": 5,
    },
    "interior": {
        # Sequential walkthrough – needs loop closure for rooms
        "max_image_size": 2400,
        "min_model_size": 10,
        "block_size": 35,
        "use_sequential": True,
        "sequential_overlap": 18,
        "loop_detection": True,
        "quadratic_overlap": True,
        "max_reg_trials": 4,
        "init_max_reg_trials": 4,
    },
    "exterior": {
        # Facade coverage – sequential with moderate overlap
        "max_image_size": 2400,
        "min_model_size": 15,
        "block_size": 35,
        "use_sequential": True,
        "sequential_overlap": 12,
        "loop_detection": True,
        "quadratic_overlap": True,
        "max_reg_trials": 4,
        "init_max_reg_trials": 4,
    },
}


def list_images(image_dir: Path) -> list[Path]:
    return sorted(
        [
            path
            for path in image_dir.rglob("*")
            if path.is_file() and path.suffix.lower() in SUPPORTED_EXTENSIONS
        ]
    )


def link_or_copy(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        return

    try:
        target.hardlink_to(source)
    except OSError:
        shutil.copy2(source, target)


def copy_tree(source_dir: Path, target_dir: Path) -> None:
    target_dir.mkdir(parents=True, exist_ok=True)
    for path in source_dir.iterdir():
        target = target_dir / path.name
        if path.is_dir():
            copy_tree(path, target)
        else:
            shutil.copy2(path, target)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--image-path", required=True)
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--scene-type", required=True)
    parser.add_argument("--max-image-size", type=int, default=None)
    parser.add_argument("--threads", type=int, default=None)
    parser.add_argument("--chunk-size", type=int, default=24)
    parser.add_argument("--chunk-overlap", type=int, default=8)
    return parser.parse_args()


def detect_gpu_available() -> bool:
    """Try to detect if GPU (CUDA) is available for pycolmap."""
    try:
        return pycolmap.Device.cuda is not None
    except Exception:
        return False


def registered_image_names(reconstruction) -> list[str]:
    names: list[str] = []
    try:
        images = reconstruction.images
        values = images.values() if hasattr(images, "values") else images
        for image in values:
            name = getattr(image, "name", None)
            if name:
                names.append(str(name))
    except Exception:
        pass
    return sorted(set(names))


def create_chunk_windows(
    image_files: list[Path], chunk_size: int, overlap: int, offset: int, label: str
) -> list[tuple[str, int, int, int, list[Path]]]:
    if len(image_files) <= chunk_size:
        return [(label, 0, chunk_size, overlap, image_files)]

    step = max(1, chunk_size - overlap)
    chunks: list[tuple[str, int, int, int, list[Path]]] = []
    start = max(0, min(offset, len(image_files) - 1))
    while start < len(image_files):
        chunk = image_files[start:start + chunk_size]
        if len(chunk) >= max(8, min(chunk_size, 12)):
            chunks.append((label, start, chunk_size, overlap, chunk))
        if start + chunk_size >= len(image_files):
            break
        start += step
    return chunks


def build_chunk_candidates(image_files: list[Path], chunk_size: int, overlap: int) -> list[tuple[str, int, int, int, list[Path]]]:
    seen: set[tuple[int, int]] = set()
    candidates: list[tuple[str, int, int, int, list[Path]]] = []

    def register(size: int, local_overlap: int, offset: int, label: str) -> None:
        for candidate in create_chunk_windows(image_files, size, local_overlap, offset, label):
            _, start, _, _, chunk = candidate
            key = (start, len(chunk))
            if key in seen:
                continue
            seen.add(key)
            candidates.append(candidate)

    register(chunk_size, overlap, 0, "primary")
    if len(image_files) > chunk_size:
        primary_half_step = max(1, (chunk_size - overlap) // 2)
        register(chunk_size, overlap, primary_half_step, "shifted")
        fallback_size = max(16, chunk_size - 6)
        fallback_overlap = min(fallback_size - 4, max(6, overlap - 2))
        register(fallback_size, fallback_overlap, 0, "salvage")
        fallback_half_step = max(1, (fallback_size - fallback_overlap) // 2)
        register(fallback_size, fallback_overlap, fallback_half_step, "salvage-shifted")

    return candidates


def try_transitive_matching(database_path: Path, matching_options, device, image_count: int) -> bool:
    if not ENABLE_TRANSITIVE_MATCHING or image_count > MAX_TRANSITIVE_MATCHING_IMAGES:
        return False

    matcher = getattr(pycolmap, "match_transitive", None)
    if matcher is None:
        return False
    try:
        matcher(
            str(database_path),
            matching_options=matching_options,
            device=device,
        )
        return True
    except TypeError:
        try:
            matcher(str(database_path))
            return True
        except Exception:
            return False
    except Exception:
        return False


def should_run_exhaustive_refinement(scene_type: str, image_count: int) -> bool:
    return scene_type == "interior" and image_count <= MAX_EXHAUSTIVE_REFINEMENT_IMAGES


def run_mapping_for_images(
    image_files: list[Path],
    workspace: Path,
    scene_type: str,
    cfg: dict,
    max_image_size: int,
    threads: int,
    device,
    use_gpu: bool,
    chunk_index: int | None = None,
):
    capture_images = workspace / "images"
    sparse_root = workspace / "sparse"
    database_path = workspace / "database.db"
    capture_images.mkdir(parents=True, exist_ok=True)
    sparse_root.mkdir(parents=True, exist_ok=True)

    for image in image_files:
        link_or_copy(image, capture_images / image.name)

    extraction_options = pycolmap.FeatureExtractionOptions()
    extraction_options.max_image_size = max_image_size
    extraction_options.num_threads = threads
    extraction_options.use_gpu = use_gpu

    matching_options = pycolmap.FeatureMatchingOptions()
    matching_options.num_threads = max(1, min(threads, MAX_MATCHING_THREADS))
    matching_options.use_gpu = use_gpu
    matching_options.guided_matching = True

    mapping_options = pycolmap.IncrementalPipelineOptions()
    mapping_options.num_threads = max(1, min(threads, MAX_MAPPING_THREADS))
    mapping_options.multiple_models = False
    mapping_options.min_model_size = min(cfg["min_model_size"], max(3, len(image_files) // 3))
    mapping_options.mapper.num_threads = mapping_options.num_threads
    mapping_options.mapper.max_reg_trials = cfg["max_reg_trials"]
    mapping_options.mapper.init_max_reg_trials = cfg["init_max_reg_trials"]

    pycolmap.extract_features(
        str(database_path),
        str(capture_images),
        camera_mode=pycolmap.CameraMode.SINGLE,
        extraction_options=extraction_options,
        device=device,
    )

    if cfg["use_sequential"]:
        sequential_pairing = pycolmap.SequentialPairingOptions()
        sequential_pairing.overlap = min(cfg["sequential_overlap"], max(3, len(image_files) - 1))
        sequential_pairing.quadratic_overlap = cfg["quadratic_overlap"]
        sequential_pairing.loop_detection = cfg["loop_detection"]
        sequential_pairing.num_threads = matching_options.num_threads
        pycolmap.match_sequential(
            str(database_path),
            matching_options=matching_options,
            pairing_options=sequential_pairing,
            device=device,
        )
        try_transitive_matching(database_path, matching_options, device, len(image_files))
        if should_run_exhaustive_refinement(scene_type, len(image_files)):
            pairing_options = pycolmap.ExhaustivePairingOptions()
            pairing_options.block_size = max(8, min(len(image_files), cfg["block_size"]))
            pycolmap.match_exhaustive(
                str(database_path),
                matching_options=matching_options,
                pairing_options=pairing_options,
                device=device,
            )
    else:
        pairing_options = pycolmap.ExhaustivePairingOptions()
        pairing_options.block_size = cfg["block_size"]
        pycolmap.match_exhaustive(
            str(database_path),
            matching_options=matching_options,
            pairing_options=pairing_options,
            device=device,
        )

    reconstructions = pycolmap.incremental_mapping(
        str(database_path),
        str(capture_images),
        str(sparse_root),
        options=mapping_options,
    )
    if not reconstructions:
        return None

    best_id, best = max(
        reconstructions.items(),
        key=lambda item: (item[1].num_reg_images(), item[1].num_points3D()),
    )
    return best_id, best, sparse_root / str(best_id)


def summarize_chunk(index: int, plan: str, chunk: list[Path], result) -> dict:
    if result is None:
        return {
            "index": index,
            "plan": plan,
            "startFrame": chunk[0].name if chunk else "",
            "endFrame": chunk[-1].name if chunk else "",
            "inputImages": len(chunk),
            "registeredImages": 0,
            "registeredRatio": 0,
            "pointCount": 0,
            "meanReprojectionError": None,
            "valid": False,
            "salvageable": False,
            "reason": "chunk-sem-mapa"
        }

    _, reconstruction, _ = result
    registered = reconstruction.num_reg_images()
    ratio = registered / max(len(chunk), 1)
    points = reconstruction.num_points3D()
    reprojection = reconstruction.compute_mean_reprojection_error()
    valid = (
        ratio >= INTERIOR_CHUNK_MIN_REGISTERED_RATIO and
        points >= INTERIOR_CHUNK_MIN_POINT_COUNT and
        reprojection <= INTERIOR_CHUNK_MAX_REPROJECTION_ERROR
    )
    salvageable = (
        ratio >= INTERIOR_SALVAGE_MIN_REGISTERED_RATIO and
        points >= INTERIOR_SALVAGE_MIN_POINT_COUNT and
        reprojection <= INTERIOR_SALVAGE_MAX_REPROJECTION_ERROR
    )
    reason = None
    if not valid:
        reason = f"ratio={ratio:.2f}, points={points}, reprojection={reprojection:.2f}"
    return {
        "index": index,
        "plan": plan,
        "startFrame": chunk[0].name if chunk else "",
        "endFrame": chunk[-1].name if chunk else "",
        "inputImages": len(chunk),
        "registeredImages": registered,
        "registeredRatio": ratio,
        "pointCount": points,
        "meanReprojectionError": reprojection,
        "valid": valid,
        "salvageable": salvageable,
        "reason": reason
    }


def compute_merge_confidence(global_payload: dict, chunk_stats: dict | None) -> float:
    registered_score = float(global_payload.get("registeredRatio") or 0)
    point_score = min(1.0, float(global_payload.get("pointCount") or 0) / 15000)
    observation_score = min(1.0, float(global_payload.get("meanObservationsPerRegImage") or 0) / 550)
    reprojection = global_payload.get("meanReprojectionError")
    reprojection_score = 0.0 if reprojection is None else max(0.0, 1 - max(0.0, float(reprojection) - 0.8) / 1.2)
    chunk_score = float((chunk_stats or {}).get("validRatio") or registered_score)
    return round(max(0.0, min(1.0, registered_score * 0.34 + chunk_score * 0.2 + point_score * 0.18 + observation_score * 0.18 + reprojection_score * 0.1)), 3)


def run_mapping_with_fallback(
    image_files: list[Path],
    workspace: Path,
    scene_type: str,
    cfg: dict,
    max_image_size: int,
    threads: int,
    device,
    use_gpu: bool,
    label: str,
):
    if workspace.exists():
        shutil.rmtree(workspace)

    try:
        result = run_mapping_for_images(
            image_files,
            workspace,
            scene_type,
            cfg,
            max_image_size,
            threads,
            device,
            use_gpu,
        )
        return result, use_gpu
    except Exception as gpu_err:
        if not use_gpu:
            raise
        print(f"[colmap] {label} GPU failed ({gpu_err}), falling back to CPU", flush=True)
        if workspace.exists():
            shutil.rmtree(workspace)
        result = run_mapping_for_images(
            image_files,
            workspace,
            scene_type,
            cfg,
            max_image_size,
            threads,
            pycolmap.Device.cpu,
            False,
        )
        return result, False


def build_reconstruction_payload(result, input_count: int) -> dict:
    _, reconstruction, _ = result
    registered_images = reconstruction.num_reg_images()
    return {
        "registeredImages": registered_images,
        "registeredRatio": registered_images / max(input_count, 1),
        "pointCount": reconstruction.num_points3D(),
        "meanReprojectionError": reconstruction.compute_mean_reprojection_error(),
        "meanTrackLength": reconstruction.compute_mean_track_length(),
        "meanObservationsPerRegImage": reconstruction.compute_mean_observations_per_reg_image(),
    }


def legacy_main() -> int:
    args = parse_args()
    source_images = Path(args.image_path).resolve()
    workspace = Path(args.workspace).resolve()
    capture_dir = workspace / "capture"
    capture_images = capture_dir / "images"
    sparse_root = workspace / "sparse"
    database_path = workspace / "database.db"
    capture_sparse = capture_dir / "sparse" / "0"
    sparse_ply = workspace / "sparse.ply"
    metrics_path = workspace / "metrics.json"

    workspace.mkdir(parents=True, exist_ok=True)
    capture_images.mkdir(parents=True, exist_ok=True)
    sparse_root.mkdir(parents=True, exist_ok=True)

    image_files = list_images(source_images)
    if not image_files:
      raise RuntimeError("Nenhuma imagem valida foi encontrada para o COLMAP.")

    for image in image_files:
        link_or_copy(image, capture_images / image.name)

    # -------------------------------------------------------------------
    # Resolve scene config
    # -------------------------------------------------------------------
    scene_type = args.scene_type
    cfg = SCENE_CONFIG.get(scene_type, SCENE_CONFIG["interior"])

    # -------------------------------------------------------------------
    # Hardware budgets – use up to 75% of CPU, try GPU first
    # -------------------------------------------------------------------
    cpu_budget = max(1, min(os.cpu_count() or 1, MAX_EXTRACTION_THREADS))
    gpu_available = detect_gpu_available()
    device = pycolmap.Device.auto if gpu_available else pycolmap.Device.cpu
    use_gpu = gpu_available

    device_label = "GPU (CUDA)" if gpu_available else "CPU"
    print(f"[colmap] scene_type={scene_type}, device={device_label}, threads={cpu_budget}, images={len(image_files)}", flush=True)

    # -------------------------------------------------------------------
    # Dynamic min_model_size based on scene type + image count
    # -------------------------------------------------------------------
    base_min = cfg["min_model_size"]
    dynamic_min = min(base_min, max(3, len(image_files) // 3))

    # -------------------------------------------------------------------
    # Feature Extraction – GPU accelerated when available
    # -------------------------------------------------------------------
    extraction_options = pycolmap.FeatureExtractionOptions()
    extraction_options.max_image_size = cfg["max_image_size"]
    extraction_options.num_threads = cpu_budget
    extraction_options.use_gpu = use_gpu

    # -------------------------------------------------------------------
    # Feature Matching – GPU accelerated when available
    # -------------------------------------------------------------------
    matching_options = pycolmap.FeatureMatchingOptions()
    matching_options.num_threads = max(1, min(cpu_budget, MAX_MATCHING_THREADS))
    matching_options.use_gpu = use_gpu
    matching_options.guided_matching = True

    # -------------------------------------------------------------------
    # Mapping options
    # -------------------------------------------------------------------
    mapping_options = pycolmap.IncrementalPipelineOptions()
    mapping_options.num_threads = max(1, min(cpu_budget, MAX_MAPPING_THREADS))
    mapping_options.multiple_models = False
    mapping_options.min_model_size = dynamic_min
    mapping_options.mapper.num_threads = mapping_options.num_threads
    mapping_options.mapper.max_reg_trials = cfg["max_reg_trials"]
    mapping_options.mapper.init_max_reg_trials = cfg["init_max_reg_trials"]

    # -------------------------------------------------------------------
    # Extract features
    # -------------------------------------------------------------------
    try:
        pycolmap.extract_features(
            str(database_path),
            str(capture_images),
            camera_mode=pycolmap.CameraMode.SINGLE,
            extraction_options=extraction_options,
            device=device,
        )
    except Exception as gpu_err:
        if use_gpu:
            print(f"[colmap] GPU feature extraction failed ({gpu_err}), falling back to CPU", flush=True)
            extraction_options.use_gpu = False
            pycolmap.extract_features(
                str(database_path),
                str(capture_images),
                camera_mode=pycolmap.CameraMode.SINGLE,
                extraction_options=extraction_options,
                device=pycolmap.Device.cpu,
            )
        else:
            raise

    # -------------------------------------------------------------------
    # Matching – strategy depends on scene type
    # -------------------------------------------------------------------
    try:
        if cfg["use_sequential"]:
            sequential_pairing = pycolmap.SequentialPairingOptions()
            sequential_pairing.overlap = cfg["sequential_overlap"]
            sequential_pairing.quadratic_overlap = cfg["quadratic_overlap"]
            sequential_pairing.loop_detection = cfg["loop_detection"]
            sequential_pairing.num_threads = matching_options.num_threads
            pycolmap.match_sequential(
                str(database_path),
                matching_options=matching_options,
                pairing_options=sequential_pairing,
                device=device if use_gpu else pycolmap.Device.cpu,
            )
        else:
            pairing_options = pycolmap.ExhaustivePairingOptions()
            pairing_options.block_size = cfg["block_size"]
            pycolmap.match_exhaustive(
                str(database_path),
                matching_options=matching_options,
                pairing_options=pairing_options,
                device=device if use_gpu else pycolmap.Device.cpu,
            )
    except Exception as gpu_err:
        if use_gpu:
            print(f"[colmap] GPU matching failed ({gpu_err}), falling back to CPU", flush=True)
            matching_options.use_gpu = False
            if cfg["use_sequential"]:
                pycolmap.match_sequential(
                    str(database_path),
                    matching_options=matching_options,
                    pairing_options=sequential_pairing,
                    device=pycolmap.Device.cpu,
                )
            else:
                pycolmap.match_exhaustive(
                    str(database_path),
                    matching_options=matching_options,
                    pairing_options=pairing_options,
                    device=pycolmap.Device.cpu,
                )
        else:
            raise

    # -------------------------------------------------------------------
    # Incremental mapping
    # -------------------------------------------------------------------
    reconstructions = pycolmap.incremental_mapping(
        str(database_path),
        str(capture_images),
        str(sparse_root),
        options=mapping_options,
    )

    if not reconstructions:
        payload = {
            "status": "rejected",
            "reason": "O COLMAP nao conseguiu registrar imagens suficientes para montar um mapa esparso.",
            "inputImages": len(image_files),
            "registeredImages": 0,
            "registeredRatio": 0,
            "pointCount": 0,
            "meanReprojectionError": None,
            "meanTrackLength": None,
            "meanObservationsPerRegImage": None,
            "captureDir": str(capture_dir),
            "sparsePath": None,
            "pointsPlyPath": None,
        }
        metrics_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf8")
        print(json.dumps(payload, ensure_ascii=False))
        return 2

    best_id, best = max(
        reconstructions.items(),
        key=lambda item: (item[1].num_reg_images(), item[1].num_points3D()),
    )
    best_dir = sparse_root / str(best_id)
    capture_sparse.parent.mkdir(parents=True, exist_ok=True)
    if capture_sparse.exists():
        shutil.rmtree(capture_sparse)
    copy_tree(best_dir, capture_sparse)
    best.export_PLY(str(sparse_ply))

    payload = {
        "status": "ok",
        "backend": "pycolmap",
        "inputImages": len(image_files),
        "registeredImages": best.num_reg_images(),
        "registeredRatio": best.num_reg_images() / max(len(image_files), 1),
        "pointCount": best.num_points3D(),
        "meanReprojectionError": best.compute_mean_reprojection_error(),
        "meanTrackLength": best.compute_mean_track_length(),
        "meanObservationsPerRegImage": best.compute_mean_observations_per_reg_image(),
        "captureDir": str(capture_dir),
        "sparsePath": str(capture_sparse),
        "pointsPlyPath": str(sparse_ply),
        "device": device_label,
        "sceneType": scene_type,
        "minModelSize": dynamic_min,
    }

    metrics_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps(payload, ensure_ascii=False))
    return 0


def main() -> int:
    args = parse_args()
    source_images = Path(args.image_path).resolve()
    workspace = Path(args.workspace).resolve()
    capture_dir = workspace / "capture"
    capture_images = capture_dir / "images"
    capture_sparse = capture_dir / "sparse" / "0"
    sparse_ply = workspace / "sparse.ply"
    metrics_path = workspace / "metrics.json"
    partial_metrics_path = workspace / "partial-metrics.json"

    if workspace.exists():
        shutil.rmtree(workspace)
    workspace.mkdir(parents=True, exist_ok=True)
    capture_images.mkdir(parents=True, exist_ok=True)

    image_files = list_images(source_images)
    if not image_files:
        raise RuntimeError("Nenhuma imagem valida foi encontrada para o COLMAP.")

    scene_type = args.scene_type
    cfg = SCENE_CONFIG.get(scene_type, SCENE_CONFIG["interior"])
    max_image_size = args.max_image_size or cfg["max_image_size"]
    cpu_budget = max(1, min(args.threads or (os.cpu_count() or 1), MAX_EXTRACTION_THREADS))
    gpu_available = detect_gpu_available()
    device = pycolmap.Device.auto if gpu_available else pycolmap.Device.cpu
    use_gpu = gpu_available
    dynamic_min = min(cfg["min_model_size"], max(3, len(image_files) // 3))
    match_strategy = (
        "sequential+loop-closure+transitive+adaptive-chunking"
        if cfg["use_sequential"] and ENABLE_TRANSITIVE_MATCHING
        else "sequential+loop-closure+adaptive-chunking"
        if cfg["use_sequential"]
        else "exhaustive"
    )
    anchor_loop_stats = {
        "strategy": match_strategy,
        "loopClosureEnabled": bool(cfg["loop_detection"]),
        "transitiveMatchingEnabled": bool(cfg["use_sequential"] and ENABLE_TRANSITIVE_MATCHING),
        "customAnchorPairs": 0,
    }

    print(
        f"[colmap] scene_type={scene_type}, device={'GPU (CUDA)' if use_gpu else 'CPU'}, "
        f"threads={cpu_budget}, max_image_size={max_image_size}, images={len(image_files)}",
        flush=True,
    )

    chunk_stats = None
    selected_chunk_names: set[str] = set()
    if scene_type == "interior":
        chunk_candidates = build_chunk_candidates(image_files, max(8, args.chunk_size), max(0, args.chunk_overlap))
        chunk_threads = max(1, min(cpu_budget, 6))
        chunk_metrics = []
        valid_names: set[str] = set()
        salvageable_names: set[str] = set()

        print(
            f"[colmap] interior chunks={len(chunk_candidates)}, chunk_size={args.chunk_size}, overlap={args.chunk_overlap}",
            flush=True,
        )
        for index, (plan, _, _, _, chunk) in enumerate(chunk_candidates):
            try:
                result, _ = run_mapping_with_fallback(
                    chunk,
                    workspace / "chunks" / f"chunk_{index:03d}",
                    scene_type,
                    cfg,
                    max_image_size,
                    chunk_threads,
                    device,
                    use_gpu,
                    f"chunk {index}",
                )
            except Exception as chunk_err:
                print(f"[colmap] chunk {index} invalid ({chunk_err})", flush=True)
                result = None
            metric = summarize_chunk(index, plan, chunk, result)
            chunk_metrics.append(metric)
            if result is not None:
                _, reconstruction, _ = result
                names = registered_image_names(reconstruction)
                if metric["valid"]:
                    valid_names.update(names)
                if metric["salvageable"]:
                    salvageable_names.update(names)
            executed_chunks = len(chunk_metrics)
            valid_chunks = sum(1 for item in chunk_metrics if item["valid"])
            chunk_coverage = len(valid_names) / max(len(image_files), 1)
            salvageable_coverage = len(salvageable_names) / max(len(image_files), 1)
            print(
                f"[colmap] chunk-progress executed={executed_chunks}/{len(chunk_candidates)}, "
                f"valid={valid_chunks}, valid_coverage={chunk_coverage:.2f}, "
                f"salvageable_coverage={salvageable_coverage:.2f}",
                flush=True,
            )

        valid_chunks = sum(1 for metric in chunk_metrics if metric["valid"])
        salvageable_chunks = sum(1 for metric in chunk_metrics if metric["salvageable"])
        chunk_coverage = len(valid_names) / max(len(image_files), 1)
        salvageable_coverage = len(salvageable_names) / max(len(image_files), 1)
        executed_chunk_count = len(chunk_metrics)
        chunk_stats = {
            "chunkSize": args.chunk_size,
            "overlap": args.chunk_overlap,
            "totalChunks": executed_chunk_count,
            "validChunks": valid_chunks,
            "invalidChunks": executed_chunk_count - valid_chunks,
            "validRatio": valid_chunks / max(executed_chunk_count, 1),
            "mergedFrames": len(valid_names),
            "coveredImageRatio": chunk_coverage,
            "salvageableChunks": salvageable_chunks,
            "salvageableFrames": len(salvageable_names),
            "salvageableImageRatio": salvageable_coverage,
            "chunks": chunk_metrics,
        }
        selected_chunk_names = valid_names if valid_names else salvageable_names
        partial_metrics_path.write_text(
            json.dumps(
                {
                    "status": "partial",
                    "reason": "Chunks do COLMAP concluidos; mapa global ainda nao consolidado.",
                    "inputImages": len(image_files),
                    "registeredImages": 0,
                    "registeredRatio": 0,
                    "pointCount": 0,
                    "meanReprojectionError": None,
                    "meanTrackLength": None,
                    "meanObservationsPerRegImage": None,
                    "captureDir": str(capture_dir),
                    "sparsePath": None,
                    "pointsPlyPath": None,
                    "registeredImageNames": sorted(selected_chunk_names),
                    "chunkStats": chunk_stats,
                    "mergeConfidence": 0,
                    "matchStrategy": match_strategy,
                    "anchorLoopStats": anchor_loop_stats,
                    "maxImageSize": max_image_size,
                    "device": "GPU (CUDA)" if use_gpu else "CPU",
                    "sceneType": scene_type,
                    "minModelSize": dynamic_min,
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf8",
        )

    global_result, global_used_gpu = run_mapping_with_fallback(
        image_files,
        workspace / "global",
        scene_type,
        cfg,
        max_image_size,
        cpu_budget,
        device,
        use_gpu,
        "global map",
    )

    if not global_result:
        payload = {
            "status": "rejected",
            "reason": "O COLMAP nao conseguiu registrar imagens suficientes para montar um mapa esparso.",
            "inputImages": len(image_files),
            "registeredImages": 0,
            "registeredRatio": 0,
            "pointCount": 0,
            "meanReprojectionError": None,
            "meanTrackLength": None,
            "meanObservationsPerRegImage": None,
            "captureDir": str(capture_dir),
            "sparsePath": None,
            "pointsPlyPath": None,
            "registeredImageNames": [],
            "chunkStats": chunk_stats,
            "mergeConfidence": 0,
            "matchStrategy": match_strategy,
            "anchorLoopStats": anchor_loop_stats,
            "maxImageSize": max_image_size,
            "device": "GPU (CUDA)" if global_used_gpu else "CPU",
            "sceneType": scene_type,
            "minModelSize": dynamic_min,
        }
        metrics_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf8")
        print(json.dumps(payload, ensure_ascii=False))
        return 2

    _, best, best_dir = global_result
    capture_sparse.parent.mkdir(parents=True, exist_ok=True)
    if capture_sparse.exists():
        shutil.rmtree(capture_sparse)
    if capture_images.exists():
        shutil.rmtree(capture_images)
    capture_images.mkdir(parents=True, exist_ok=True)
    copy_tree(workspace / "global" / "images", capture_images)
    copy_tree(best_dir, capture_sparse)
    best.export_PLY(str(sparse_ply))

    payload = {
        "status": "ok",
        "backend": "pycolmap",
        "inputImages": len(image_files),
        "captureDir": str(capture_dir),
        "sparsePath": str(capture_sparse),
        "pointsPlyPath": str(sparse_ply),
        "registeredImageNames": registered_image_names(best),
        "chunkStats": chunk_stats,
        "matchStrategy": match_strategy,
        "anchorLoopStats": anchor_loop_stats,
        "maxImageSize": max_image_size,
        "device": "GPU (CUDA)" if global_used_gpu else "CPU",
        "sceneType": scene_type,
        "minModelSize": dynamic_min,
        **build_reconstruction_payload(global_result, len(image_files)),
    }
    payload["mergeConfidence"] = compute_merge_confidence(payload, chunk_stats)

    metrics_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        message = str(exc).strip()
        lower = message.lower()
        if "consume a lot of ram per thread" in lower or "std::bad_alloc" in lower or "bad allocation" in lower:
            message = "A validacao geometrica do COLMAP excedeu a memoria disponivel durante a extracao de features."
        payload = {
            "status": "error",
            "reason": message,
        }
        print(json.dumps(payload, ensure_ascii=False))
        raise SystemExit(1)
