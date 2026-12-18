cmake_minimum_required(VERSION 3.16)
project(curl_pump_timing_test NONE)

# ---------------------------------------------------------------------------
# T-0062: standalone non-blocking timing test for the libcurl multi-handle.
#
# Builds test_curl_pump_timing_standalone.c against the prebuilt static
# libcurl installed by SCons in its verified native cache.
#
# Usage (from repo root):
#   cmake -S client/tests -B client/tests/build
#   cmake --build client/tests/build
#   ctest --test-dir client/tests/build --output-on-failure
#
# Run SCons in client/ first. Configuration never downloads a dependency.
find_package(Python3 REQUIRED COMPONENTS Interpreter)
execute_process(
    COMMAND "${Python3_EXECUTABLE}" -c "import curl_vendor; print(curl_vendor.ensure(build_missing=False))"
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/.."
    RESULT_VARIABLE CURL_RESULT OUTPUT_VARIABLE CURL_PREFIX
    OUTPUT_STRIP_TRAILING_WHITESPACE
)
if(NOT CURL_RESULT EQUAL 0)
    message(FATAL_ERROR "Cannot verify curl. Run scons in client/ and reconfigure.")
endif()
set(CURL_STATIC_LIB "${CURL_PREFIX}/lib/libcurl.a")
set(CURL_INCLUDE_DIR "${CURL_PREFIX}/include")

if(NOT EXISTS "${CURL_STATIC_LIB}")
    message(FATAL_ERROR
        "Prebuilt libcurl not found at ${CURL_STATIC_LIB}.\n"
        "Run `scons` inside client/ first to vendor libcurl, then re-run cmake.")
endif()

# Resolve the cache before CMake sets CC during compiler detection.
enable_language(C)
add_executable(curl_pump_timing_standalone
    test_curl_pump_timing_standalone.c
)

target_compile_definitions(curl_pump_timing_standalone PRIVATE CURL_STATICLIB)
target_include_directories(curl_pump_timing_standalone PRIVATE "${CURL_INCLUDE_DIR}")

find_package(Threads REQUIRED)
target_link_libraries(curl_pump_timing_standalone PRIVATE "${CURL_STATIC_LIB}" Threads::Threads)

enable_testing()

add_test(
    NAME T0062_curl_pump_non_blocking_timing
    COMMAND curl_pump_timing_standalone
)

set_tests_properties(T0062_curl_pump_non_blocking_timing PROPERTIES
    LABELS "T-0062;timing;non-blocking"
)
