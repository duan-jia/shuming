cmake_minimum_required(VERSION 3.20)
project(fast-llm-reasoner LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

set(CMAKE_RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/bin)
set(CMAKE_LIBRARY_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/lib)
set(CMAKE_ARCHIVE_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/lib)

include(FetchContent)

FetchContent_Declare(
    muduo
    GIT_REPOSITORY https://github.com/chenshuo/muduo.git
    # Keep clean builds reproducible; do not follow the moving master branch.
    GIT_TAG        f1fc77e0c13b80e5086ff457362c8a86d1b609d4
)

set(MUDUO_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(MUDUO_BUILD_TESTS OFF CACHE BOOL "" FORCE)

FetchContent_Declare(
    json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG        v3.11.3
)

FetchContent_Declare(
    spdlog
    GIT_REPOSITORY https://github.com/gabime/spdlog.git
    GIT_TAG        v1.14.1
)

FetchContent_Declare(
    jwt_cpp
    GIT_REPOSITORY https://github.com/Thalhammer/jwt-cpp.git
    GIT_TAG        v0.7.0
)

set(JWT_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(JWT_BUILD_TESTS OFF CACHE BOOL "" FORCE)

option(GGML_CUDA "Enable CUDA" ON)
option(LLAMA_COMMON OFF)
option(LLAMA_BUILD_TESTS OFF)
option(LLAMA_BUILD_EXAMPLES OFF)
option(LLAMA_BUILD_SERVER OFF)
option(LLAMA_BUILD_TOOLS OFF)

# llama.cpp is used for BGE embeddings; generation runs in a separate API service.
FetchContent_Declare(
    llama_cpp
    GIT_REPOSITORY https://github.com/ggml-org/llama.cpp.git
    # API compatibility is validated against this exact revision.
    GIT_TAG        ad6c66839af3c5646fba8c6c2e2087a1e4e38948
)

set(FAISS_ENABLE_GPU OFF CACHE BOOL "" FORCE)
set(FAISS_ENABLE_PYTHON OFF CACHE BOOL "" FORCE)
set(FAISS_ENABLE_C_API OFF CACHE BOOL "" FORCE)
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(FAISS_OPT_LEVEL generic CACHE STRING "" FORCE)

FetchContent_Declare(
    faiss
    GIT_REPOSITORY https://github.com/facebookresearch/faiss.git
    GIT_TAG        v1.9.0
)

FetchContent_Declare(
    httplib
    GIT_REPOSITORY https://github.com/yhirose/cpp-httplib.git
    GIT_TAG        v0.14.3
)

# Make nlohmann-json available before jwt-cpp. jwt-cpp uses find_package() and
# otherwise downloads a second copy, which creates a duplicate CMake target.
FetchContent_MakeAvailable(muduo json spdlog)
set(nlohmann_json_DIR "${json_BINARY_DIR}" CACHE PATH "" FORCE)
FetchContent_MakeAvailable(jwt_cpp llama_cpp faiss httplib)

# Muduo hard-codes -march=native independently of GGML_NATIVE. Keep portable
# builds and compiler-cache entries safe to reuse on other x86-64 machines.
if(NOT GGML_NATIVE AND CMAKE_SYSTEM_PROCESSOR MATCHES "^(x86_64|AMD64|amd64)$"
   AND CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(muduo_base PRIVATE -march=x86-64)
    target_compile_options(muduo_net PRIVATE -march=x86-64)
endif()

add_subdirectory(engine)
