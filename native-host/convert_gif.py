import json
import sys

from PIL import Image, ImageSequence


def main():
    try:
        input_path, output_path = sys.argv[1:3]
        with Image.open(input_path) as image:
            durations = []
            frames = []
            for frame in ImageSequence.Iterator(image):
                durations.append(max(20, int(frame.info.get("duration", 100))))
                frames.append(frame.convert("RGBA"))
            loop = int(image.info.get("loop", 0))
        if not frames:
            raise ValueError("The image contains no frames")
        frames[0].save(
            output_path,
            format="GIF",
            save_all=True,
            append_images=frames[1:],
            duration=durations,
            loop=loop,
            disposal=2,
            optimize=False,
        )
        with Image.open(output_path) as converted:
            frame_count = getattr(converted, "n_frames", 1)
            if converted.format != "GIF":
                raise ValueError("Converted output is not a GIF")
        print(json.dumps({"success": True, "frames": frame_count}))
    except Exception as error:
        print(json.dumps({"success": False, "error": str(error)}))
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
