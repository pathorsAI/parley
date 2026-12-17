# CMake toolchain file for the C++ dependencies CMake builds on Windows
# (whisper-rs-sys: whisper.cpp and ggml; knf-rs-sys: kaldi-native-fbank).
# .cargo/config.toml hands it to the cmake crate through
# CMAKE_TOOLCHAIN_FILE_x86_64_pc_windows_msvc, so it applies to the
# x86_64-pc-windows-msvc target only.
#
# Rust links the static C runtime on that target (+crt-static), so these
# libraries must be compiled /MT too. The cmake crate already puts /MT in
# CMAKE_<LANG>_FLAGS, but neither project sets policy CMP0091 (they require
# CMake 3.5 and 3.10), so CMake also appends /MD to the per-configuration
# flags, CMAKE_<LANG>_FLAGS_RELEASE and friends. Those come later on the
# command line, and cl.exe takes the last one: the libraries would stay /MD.
# A toolchain file cannot change the project's policy, but the rules file
# below is read after CMake's MSVC defaults and before they become the cache
# values, which is the documented place to rewrite them.

set(CMAKE_USER_MAKE_RULES_OVERRIDE "${CMAKE_CURRENT_LIST_DIR}/msvc-static-crt-rules.cmake")

# For projects that do set CMP0091 to NEW: the same choice, the CMake way.
set(CMAKE_MSVC_RUNTIME_LIBRARY MultiThreaded)

# Without a toolchain file the cmake crate names cl.exe for the Ninja
# generator; with one it does not, and CMake would take the first C or C++
# compiler on PATH. Keep it MSVC's.
foreach(lang C CXX ASM)
  if(NOT CMAKE_${lang}_COMPILER)
    set(CMAKE_${lang}_COMPILER cl)
  endif()
endforeach()
