"""NGDM streaming 2x SDR RIFE interpolation glue (tolerant for web HLS/MP4 streams)."""
import importlib.util
import json
import math
import os
import sys
from fractions import Fraction

sys.dont_write_bytecode = True
ERROR_PREFIX = "NGDM_MEMC_UNSUPPORTED_INPUT"


def unsupported(reason):
    raise ValueError(ERROR_PREFIX + ": " + reason)


def integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def read_settings(raw, script_file, reported_fps):
    if not isinstance(raw, str) or len(raw.encode("utf-8")) > 16384:
        unsupported("Invalid configuration")
    try:
        settings = json.loads(raw)
    except (ValueError, TypeError):
        unsupported("Invalid configuration")
    if not isinstance(settings, dict) or not integer(settings.get("schemaVersion")) or settings["schemaVersion"] != 1:
        unsupported("Unsupported configuration version")
    root = settings.get("runtimeRoot")
    if not isinstance(root, str) or not os.path.isabs(root):
        unsupported("Invalid component location")
    if os.path.normcase(os.path.realpath(root)) != os.path.normcase(os.path.dirname(os.path.realpath(script_file))):
        unsupported("Component location mismatch")
    device = settings.get("deviceId")
    if not integer(device) or not 0 <= device <= 63:
        unsupported("An explicitly selected DirectML adapter is required")
    numerator, denominator = settings.get("fpsNum"), settings.get("fpsDen")
    if not integer(numerator) or not integer(denominator) or not 0 < numerator <= 1000000 or not 0 < denominator <= 100000:
        unsupported("Unknown source frame rate")
    fps = Fraction(numerator, denominator)
    if not 8 <= fps <= 61:
        unsupported("Source frame rate is outside the supported range: %s" % fps)
    if isinstance(reported_fps, (int, float)) and not isinstance(reported_fps, bool) and math.isfinite(reported_fps) and reported_fps > 0:
        if abs(float(fps) - reported_fps) > 0.08:
            unsupported("Source frame rate changed: %s vs %.4f" % (fps, reported_fps))
    color = settings.get("color")
    if not isinstance(color, dict):
        color = {"matrix": 1, "transfer": 1, "primaries": 1, "range": 1}
    allowed = {"matrix": (1, 5, 6), "transfer": (1, 6), "primaries": (1, 5, 6), "range": (0, 1)}
    clean_color = {}
    for key, values in allowed.items():
        val = color.get(key)
        clean_color[key] = val if (integer(val) and val in values) else 1
    return settings, fps, clean_color


def normalize_frame(frame, color):
    props = frame.props
    # Reject true HDR frames dynamically if PQ (16) or HLG (18) appears mid-stream
    tr = props.get("_Transfer")
    if tr in (16, 18):
        unsupported("HDR transfer is not supported for RIFE")
    result = frame.copy()
    result.props["_ColorRange"] = color["range"]
    result.props["_ColorSpace"] = color["matrix"]
    result.props["_Matrix"] = color["matrix"]
    result.props["_Transfer"] = color["transfer"]
    result.props["_Primaries"] = color["primaries"]
    return result


def load_helper(root):
    helper_path = os.path.join(root, "vs-scripts", "vsmlrt.py")
    name = "_ngdm_frame_interpolation_vsmlrt"
    spec = importlib.util.spec_from_file_location(name, helper_path)
    if spec is None or spec.loader is None:
        unsupported("Interpolation helper (vsmlrt.py) is unavailable")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    module.models_path = os.path.join(root, "vs-plugins", "models")
    module.plugins_path = os.path.join(root, "vs-plugins")
    return module


def build_output(source, raw_settings, native_fps, script_file):
    import vapoursynth as vs

    settings, fps, color = read_settings(raw_settings, script_file, native_fps)
    fmt = source.format
    if fmt is None or fmt.color_family != vs.YUV or fmt.sample_type != vs.INTEGER or fmt.bits_per_sample not in (8, 10):
        unsupported("Unsupported source pixel format: %s" % (fmt.name if fmt else "None"))
    if fmt.subsampling_w not in (0, 1) or fmt.subsampling_h not in (0, 1):
        unsupported("Unsupported source chroma layout")

    _maxw = int(settings.get("maxWidth", 1920))
    _maxh = int(settings.get("maxHeight", 1088))
    if source.width > _maxw or source.height > _maxh:
        if settings.get("allowDownscale", True) is not True:
            unsupported("Source dimensions are outside the supported range: %dx%d" % (source.width, source.height))
        _scale = min(_maxw / source.width, _maxh / source.height)
        _neww = max(16, int(round(source.width * _scale / 2) * 2))
        _newh = max(16, int(round(source.height * _scale / 2) * 2))
        source = source.resize.Bicubic(width=_neww, height=_newh, format=source.format.id)
        fmt = source.format

    if source.num_frames < 2:
        unsupported("Source is too short")

    core = vs.core
    core.num_threads = int(settings.get("vsThreads", 4))
    core.max_cache_size = int(settings.get("vsCacheMB", 256))
    root = settings["runtimeRoot"]
    range_name = "limited" if color["range"] == 1 else "full"

    plugin = os.path.join(root, "vs-plugins", "vsort.dll")
    if not os.path.exists(plugin):
        unsupported("Missing vsort.dll at " + plugin)
    if not hasattr(core, "ort"):
        core.std.LoadPlugin(path=plugin)

    helper = load_helper(root)

    checked = core.std.ModifyFrame(source, clips=source,
                                  selector=lambda n, f: normalize_frame(f, color))
    checked = checked.std.AssumeFPS(fpsnum=fps.numerator, fpsden=fps.denominator)
    rgb = checked.resize.Bicubic(format=vs.RGBS, matrix_in=color["matrix"],
                                 range_in_s=range_name, range_s="full")

    following = rgb.std.DuplicateFrames(frames=rgb.num_frames - 1).std.Trim(first=1)
    y_following = checked.std.DuplicateFrames(frames=checked.num_frames - 1).std.Trim(first=1)
    stats = core.std.PlaneStats(checked, y_following, plane=0)
    timepoint = rgb.std.BlankClip(format=vs.GRAYS, color=0.5, length=1).std.Loop(rgb.num_frames)

    _streams = int(settings.get("numStreams", 1))
    _fp16 = bool(settings.get("fp16", False))
    backend = helper.Backend.ORT_DML(device_id=settings["deviceId"], num_streams=_streams,
                                     verbosity=2, fp16=_fp16)
    inferred = helper.RIFEMerge(rgb, following, timepoint, model=helper.RIFEModel.v4_6,
                                backend=backend, scale=1, ensemble=False, _implementation=2)
    interpolated = inferred.resize.Bicubic(format=fmt.id, matrix=color["matrix"],
                                           range_in_s="full", range_s=range_name, dither_type="none")
    interpolated = interpolated.std.CopyFrameProps(checked)

    _scene_th = float(settings.get("sceneThreshold", 0.15))

    def protect_scene(n, f):
        return checked if float(f.props["PlaneStatsDiff"]) >= _scene_th else interpolated

    middle = core.std.FrameEval(interpolated, eval=protect_scene, prop_src=stats,
                                clip_src=[interpolated, checked])
    result = core.std.Interleave([checked, middle]).std.AssumeFPS(
        fpsnum=fps.numerator * 2, fpsden=fps.denominator)

    _lpath = settings.get("logPath")
    if _lpath:
        try:
            with open(_lpath, "a", encoding="utf-8") as _fh:
                _fh.write("CONFIGURED streams=%s fp16=%s threads=%s src=%dx%d out=%s\n" % (
                    _streams, _fp16, int(settings.get("vsThreads", 4)), source.width, source.height, fps * 2))
        except Exception:
            pass
    print("NGDM_MEMC_CONFIGURED " + json.dumps({"schemaVersion": 1, "backend": "DML",
          "model": "RIFE4.6", "inputFps": str(fps), "outputFps": str(fps * 2),
          "deviceId": settings["deviceId"], "sceneThreshold": _scene_th,
          "precision": "FP16" if _fp16 else "FP32", "inferenceStreams": _streams}), flush=True)
    return result


def _ngdm_try_build():
    """包一层，把任何异常写到日志文件，避免被 mpv 静默吞掉"""
    import traceback
    logpath = None
    try:
        _st = json.loads(user_data) if isinstance(user_data, str) else {}
        logpath = _st.get("logPath")
    except Exception:
        pass
    try:
        out = build_output(video_in, user_data, container_fps, __file__)
        out.set_output()
        if logpath:
            try:
                with open(logpath, "a", encoding="utf-8") as fh:
                    fh.write("SET_OUTPUT_OK\n")
            except Exception:
                pass
    except Exception:
        tb = traceback.format_exc()
        if logpath:
            try:
                with open(logpath, "a", encoding="utf-8") as fh:
                    fh.write("BUILD_FAILED\n" + tb + "\n")
            except Exception:
                pass
        print("NGDM_BUILD_FAILED " + tb.replace("\n", " | ")[:1500], flush=True)
        raise


if "video_in" in globals():
    _ngdm_try_build()
