# PlatformIO pre-script: build only the env's custom_sketch .ino.
# By default PlatformIO merges every .ino in the project into one file,
# so this script separates custom sketches defined in platformio.ini
import os

# SCons function injected by PlatformIO that defines env
Import("env")

# Get the project root path of the environment's sketch
sketch = env.GetProjectOption("custom_sketch")
sketch_path = os.path.join(env.subst("$PROJECT_DIR"), sketch)

# Override PlatformIO's env.FindInoNodes() to only return the selected sketch
env.AddMethod(lambda e: [e.File(sketch_path)], "FindInoNodes")

# Only compile the temporary <sketch>.ino.cpp file
env.Replace(SRC_FILTER=["-<*>", "+<%s.cpp>" % sketch])
