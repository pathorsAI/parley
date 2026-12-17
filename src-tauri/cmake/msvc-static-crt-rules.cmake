# Loaded through CMAKE_USER_MAKE_RULES_OVERRIDE (see msvc-static-crt.cmake),
# after CMake's MSVC platform file filled in the default flags. Swap the DLL
# runtime for the static one in every configuration. Debug becomes /MT, not
# /MTd: Rust links the release runtime in debug builds too, and the debug
# one would fail the link the same way /MD does (LNK2038).
foreach(lang C CXX)
  foreach(config DEBUG RELEASE RELWITHDEBINFO MINSIZEREL)
    string(REGEX REPLACE "/MDd?( |$)" "/MT\\1"
      CMAKE_${lang}_FLAGS_${config}_INIT "${CMAKE_${lang}_FLAGS_${config}_INIT}")
  endforeach()
endforeach()
