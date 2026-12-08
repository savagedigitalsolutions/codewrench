# Loaded through CMAKE_USER_MAKE_RULES_OVERRIDE by cross-build.sh, after CMake's Windows-GNU
# platform rules. They name DLLs libwhisper.dll; the bundle and the MSVC build use whisper.dll.
set(CMAKE_SHARED_LIBRARY_PREFIX "")
set(CMAKE_IMPORT_LIBRARY_PREFIX "")
