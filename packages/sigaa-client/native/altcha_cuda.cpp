/**
 * Dynamic CUDA Driver + NVRTC N-API addon for ALTCHA proof-of-work.
 *
 * Loads libcuda / nvcuda and libnvrtc / nvrtc64 at runtime via dlopen /
 * LoadLibraryA so no CUDA Toolkit headers or nvcc are required at build time —
 * only the NVIDIA display driver and NVRTC runtime library.
 */
#define NAPI_VERSION 8
#include <node_api.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
using LibHandle = HMODULE;
static LibHandle openLib(const char *name) { return LoadLibraryA(name); }
static void *getSym(LibHandle h, const char *sym) {
  return reinterpret_cast<void *>(GetProcAddress(h, sym));
}
#else
#include <dlfcn.h>
using LibHandle = void *;
static LibHandle openLib(const char *name) { return dlopen(name, RTLD_LAZY); }
static void *getSym(LibHandle h, const char *sym) { return dlsym(h, sym); }
#endif

namespace {

using CUresult = int;
using CUdevice = int;
using CUcontext = void *;
using CUmodule = void *;
using CUfunction = void *;
using CUstream = void *;
using CUdeviceptr = uint64_t;
using nvrtcResult = int;
using nvrtcProgram = void *;

constexpr int CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR = 75;
constexpr int CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR = 76;
constexpr int CU_FUNC_ATTRIBUTE_MAX_THREADS_PER_BLOCK = 0;
constexpr uint32_t kThreadsPerBlockCap = 256;
constexpr uint32_t kParamsBytes = 16 * 4;
constexpr uint32_t kNotFound = 0xFFFFFFFFu;

struct CudaApi {
  CUresult (*cuInit)(unsigned int) = nullptr;
  CUresult (*cuDeviceGetCount)(int *) = nullptr;
  CUresult (*cuDeviceGet)(CUdevice *, int) = nullptr;
  CUresult (*cuDeviceGetAttribute)(int *, int, CUdevice) = nullptr;
  CUresult (*cuDevicePrimaryCtxRetain)(CUcontext *, CUdevice) = nullptr;
  CUresult (*cuCtxSetCurrent)(CUcontext) = nullptr;
  CUresult (*cuModuleLoadData)(CUmodule *, const void *) = nullptr;
  CUresult (*cuModuleGetFunction)(CUfunction *, CUmodule, const char *) = nullptr;
  CUresult (*cuFuncGetAttribute)(int *, int, CUfunction) = nullptr;
  CUresult (*cuMemAlloc)(CUdeviceptr *, size_t) = nullptr;
  CUresult (*cuMemcpyHtoD)(CUdeviceptr, const void *, size_t) = nullptr;
  CUresult (*cuMemcpyDtoH)(void *, CUdeviceptr, size_t) = nullptr;
  CUresult (*cuMemsetD32)(CUdeviceptr, unsigned int, size_t) = nullptr;
  CUresult (*cuLaunchKernel)(CUfunction, unsigned int, unsigned int, unsigned int,
                             unsigned int, unsigned int, unsigned int, unsigned int,
                             CUstream, void **, void **) = nullptr;
  CUresult (*cuCtxSynchronize)(void) = nullptr;

  nvrtcResult (*nvrtcCreateProgram)(nvrtcProgram *, const char *, const char *, int,
                                    const char *const *, const char *const *) = nullptr;
  nvrtcResult (*nvrtcCompileProgram)(nvrtcProgram, int, const char *const *) = nullptr;
  nvrtcResult (*nvrtcGetProgramLogSize)(nvrtcProgram, size_t *) = nullptr;
  nvrtcResult (*nvrtcGetProgramLog)(nvrtcProgram, char *) = nullptr;
  nvrtcResult (*nvrtcGetCUBINSize)(nvrtcProgram, size_t *) = nullptr;
  nvrtcResult (*nvrtcGetCUBIN)(nvrtcProgram, char *) = nullptr;
  nvrtcResult (*nvrtcDestroyProgram)(nvrtcProgram *) = nullptr;
};

std::mutex g_mutex;
CudaApi g_api;
bool g_libs_loaded = false;
bool g_initialized = false;
CUcontext g_context = nullptr;
CUfunction g_function = nullptr;
CUdeviceptr g_params = 0;
CUdeviceptr g_found = 0;
CUdeviceptr g_keys = 0;
uint32_t g_max_batch = 0;
uint32_t g_threads = 1;

napi_value throwError(napi_env env, const std::string &msg) {
  napi_throw_error(env, nullptr, msg.c_str());
  return nullptr;
}

template <typename T>
bool loadSym(LibHandle h, const char *name, T &out) {
  out = reinterpret_cast<T>(getSym(h, name));
  return out != nullptr;
}

bool ensureLibraries(std::string &err) {
  if (g_libs_loaded) return true;
#ifdef _WIN32
  const char *driverNames[] = {"nvcuda.dll"};
  const char *nvrtcNames[] = {"nvrtc64_120_0.dll", "nvrtc64_130_0.dll", "nvrtc64_112_0.dll", "nvrtc.dll"};
#else
  const char *driverNames[] = {"libcuda.so.1", "libcuda.so"};
  const char *nvrtcNames[] = {"libnvrtc.so.12", "libnvrtc.so.13", "libnvrtc.so"};
#endif

  LibHandle cudaLib = nullptr;
  for (const char *name : driverNames) {
    cudaLib = openLib(name);
    if (cudaLib) break;
  }
  if (!cudaLib) {
    err = "CUDA driver library not found";
    return false;
  }

  LibHandle nvrtcLib = nullptr;
  for (const char *name : nvrtcNames) {
    nvrtcLib = openLib(name);
    if (nvrtcLib) break;
  }
  if (!nvrtcLib) {
    err = "NVRTC library not found";
    return false;
  }

  bool ok = true;
  ok &= loadSym(cudaLib, "cuInit", g_api.cuInit);
  ok &= loadSym(cudaLib, "cuDeviceGetCount", g_api.cuDeviceGetCount);
  ok &= loadSym(cudaLib, "cuDeviceGet", g_api.cuDeviceGet);
  ok &= loadSym(cudaLib, "cuDeviceGetAttribute", g_api.cuDeviceGetAttribute);
  ok &= loadSym(cudaLib, "cuDevicePrimaryCtxRetain", g_api.cuDevicePrimaryCtxRetain);
  ok &= loadSym(cudaLib, "cuCtxSetCurrent", g_api.cuCtxSetCurrent);
  ok &= loadSym(cudaLib, "cuModuleLoadData", g_api.cuModuleLoadData);
  ok &= loadSym(cudaLib, "cuModuleGetFunction", g_api.cuModuleGetFunction);
  ok &= loadSym(cudaLib, "cuFuncGetAttribute", g_api.cuFuncGetAttribute);
  ok &= loadSym(cudaLib, "cuMemAlloc_v2", g_api.cuMemAlloc) || loadSym(cudaLib, "cuMemAlloc", g_api.cuMemAlloc);
  ok &= loadSym(cudaLib, "cuMemcpyHtoD_v2", g_api.cuMemcpyHtoD) || loadSym(cudaLib, "cuMemcpyHtoD", g_api.cuMemcpyHtoD);
  ok &= loadSym(cudaLib, "cuMemcpyDtoH_v2", g_api.cuMemcpyDtoH) || loadSym(cudaLib, "cuMemcpyDtoH", g_api.cuMemcpyDtoH);
  ok &= loadSym(cudaLib, "cuMemsetD32_v2", g_api.cuMemsetD32) || loadSym(cudaLib, "cuMemsetD32", g_api.cuMemsetD32);
  ok &= loadSym(cudaLib, "cuLaunchKernel", g_api.cuLaunchKernel);
  ok &= loadSym(cudaLib, "cuCtxSynchronize", g_api.cuCtxSynchronize);

  ok &= loadSym(nvrtcLib, "nvrtcCreateProgram", g_api.nvrtcCreateProgram);
  ok &= loadSym(nvrtcLib, "nvrtcCompileProgram", g_api.nvrtcCompileProgram);
  ok &= loadSym(nvrtcLib, "nvrtcGetProgramLogSize", g_api.nvrtcGetProgramLogSize);
  ok &= loadSym(nvrtcLib, "nvrtcGetProgramLog", g_api.nvrtcGetProgramLog);
  ok &= loadSym(nvrtcLib, "nvrtcGetCUBINSize", g_api.nvrtcGetCUBINSize);
  ok &= loadSym(nvrtcLib, "nvrtcGetCUBIN", g_api.nvrtcGetCUBIN);
  ok &= loadSym(nvrtcLib, "nvrtcDestroyProgram", g_api.nvrtcDestroyProgram);

  if (!ok) {
    err = "required CUDA/NVRTC symbols missing";
    return false;
  }
  g_libs_loaded = true;
  return true;
}

napi_value Available(napi_env env, napi_callback_info /*info*/) {
  std::lock_guard<std::mutex> lock(g_mutex);
  bool ok = false;
  std::string err;
  if (ensureLibraries(err)) {
    int count = 0;
    if (g_api.cuInit(0) == 0 && g_api.cuDeviceGetCount(&count) == 0 && count > 0) {
      ok = true;
    }
  }
  napi_value result = nullptr;
  napi_get_boolean(env, ok, &result);
  return result;
}

napi_value Init(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2) {
    return throwError(env, "init(shaderSource, maxBatch) requires 2 arguments");
  }

  size_t srcLen = 0;
  if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &srcLen) != napi_ok) {
    return throwError(env, "shaderSource must be a string");
  }
  std::string source(srcLen, '\0');
  if (napi_get_value_string_utf8(env, argv[0], source.data(), srcLen + 1, &srcLen) != napi_ok) {
    return throwError(env, "failed to read shaderSource");
  }

  uint32_t maxBatch = 0;
  if (napi_get_value_uint32(env, argv[1], &maxBatch) != napi_ok || maxBatch == 0) {
    return throwError(env, "maxBatch must be a positive uint32");
  }

  std::lock_guard<std::mutex> lock(g_mutex);
  if (g_initialized && g_max_batch >= maxBatch) {
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
  }

  std::string libErr;
  if (!ensureLibraries(libErr)) {
    return throwError(env, libErr);
  }
  if (g_api.cuInit(0) != 0) return throwError(env, "cuInit failed");
  int count = 0;
  if (g_api.cuDeviceGetCount(&count) != 0 || count < 1) {
    return throwError(env, "no CUDA device on this machine");
  }
  CUdevice device = 0;
  if (g_api.cuDeviceGet(&device, 0) != 0) return throwError(env, "cuDeviceGet failed");

  int major = 0, minor = 0;
  if (g_api.cuDeviceGetAttribute(&major, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR, device) != 0 ||
      g_api.cuDeviceGetAttribute(&minor, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR, device) != 0) {
    return throwError(env, "cuDeviceGetAttribute failed");
  }

  CUcontext ctx = nullptr;
  if (g_api.cuDevicePrimaryCtxRetain(&ctx, device) != 0) {
    return throwError(env, "cuDevicePrimaryCtxRetain failed");
  }
  if (g_api.cuCtxSetCurrent(ctx) != 0) {
    return throwError(env, "cuCtxSetCurrent failed");
  }

  nvrtcProgram prog = nullptr;
  if (g_api.nvrtcCreateProgram(&prog, source.c_str(), "pbkdf2.cu", 0, nullptr, nullptr) != 0) {
    return throwError(env, "nvrtcCreateProgram failed");
  }
  std::string archOpt = "--gpu-architecture=sm_" + std::to_string(major) + std::to_string(minor);
  const char *opts[] = {archOpt.c_str()};
  nvrtcResult compErr = g_api.nvrtcCompileProgram(prog, 1, opts);
  if (compErr != 0) {
    size_t logSize = 0;
    std::string logText;
    if (g_api.nvrtcGetProgramLogSize(prog, &logSize) == 0 && logSize > 0) {
      logText.resize(logSize);
      g_api.nvrtcGetProgramLog(prog, logText.data());
    }
    g_api.nvrtcDestroyProgram(&prog);
    return throwError(env, "kernel compile failed: " + logText);
  }
  size_t cubinSize = 0;
  if (g_api.nvrtcGetCUBINSize(prog, &cubinSize) != 0 || cubinSize == 0) {
    g_api.nvrtcDestroyProgram(&prog);
    return throwError(env, "nvrtcGetCUBINSize failed");
  }
  std::vector<char> cubin(cubinSize);
  if (g_api.nvrtcGetCUBIN(prog, cubin.data()) != 0) {
    g_api.nvrtcDestroyProgram(&prog);
    return throwError(env, "nvrtcGetCUBIN failed");
  }
  g_api.nvrtcDestroyProgram(&prog);

  CUmodule mod = nullptr;
  if (g_api.cuModuleLoadData(&mod, cubin.data()) != 0) {
    return throwError(env, "cuModuleLoadData failed");
  }
  CUfunction fn = nullptr;
  if (g_api.cuModuleGetFunction(&fn, mod, "pbkdf2") != 0) {
    return throwError(env, "cuModuleGetFunction failed");
  }
  int maxThreads = 256;
  if (g_api.cuFuncGetAttribute(&maxThreads, CU_FUNC_ATTRIBUTE_MAX_THREADS_PER_BLOCK, fn) != 0) {
    return throwError(env, "cuFuncGetAttribute failed");
  }

  CUdeviceptr dParams = 0, dFound = 0, dKeys = 0;
  if (g_api.cuMemAlloc(&dParams, kParamsBytes) != 0 ||
      g_api.cuMemAlloc(&dFound, sizeof(uint32_t)) != 0 ||
      g_api.cuMemAlloc(&dKeys, static_cast<size_t>(maxBatch) * 32u) != 0) {
    return throwError(env, "cuMemAlloc failed");
  }

  g_context = ctx;
  g_function = fn;
  g_params = dParams;
  g_found = dFound;
  g_keys = dKeys;
  g_max_batch = maxBatch;
  g_threads = std::max<uint32_t>(1u, std::min<uint32_t>(kThreadsPerBlockCap, static_cast<uint32_t>(maxThreads)));
  g_initialized = true;

  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

napi_value RunBatch(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
    return throwError(env, "runBatch(params) requires 1 argument");
  }

  void *rawData = nullptr;
  size_t byteLength = 0;
  bool isTypedArray = false;
  if (napi_is_typedarray(env, argv[0], &isTypedArray) == napi_ok && isTypedArray) {
    napi_typedarray_type type;
    size_t length = 0;
    napi_value arraybuffer = nullptr;
    size_t byteOffset = 0;
    if (napi_get_typedarray_info(env, argv[0], &type, &length, &rawData, &arraybuffer, &byteOffset) != napi_ok) {
      return throwError(env, "failed to inspect params TypedArray");
    }
    byteLength = length;
    if (type == napi_uint32_array || type == napi_int32_array || type == napi_float32_array) {
      byteLength *= 4;
    } else if (type == napi_uint16_array || type == napi_int16_array) {
      byteLength *= 2;
    }
  } else if (napi_get_buffer_info(env, argv[0], &rawData, &byteLength) != napi_ok) {
    return throwError(env, "params must be a Buffer or Uint8Array");
  }
  if (byteLength != kParamsBytes) {
    return throwError(env, "params must be exactly 64 bytes");
  }

  uint32_t paramsCopy[16];
  std::memcpy(paramsCopy, rawData, kParamsBytes);
  uint32_t count = paramsCopy[15];
  if (count == 0) {
    napi_value nullVal = nullptr;
    napi_get_null(env, &nullVal);
    return nullVal;
  }

  uint32_t found = kNotFound;
  uint8_t keyBytes[32];

  {
    std::lock_guard<std::mutex> lock(g_mutex);
    if (!g_initialized) return throwError(env, "CUDA backend not initialized");
    if (count > g_max_batch) return throwError(env, "batch count exceeds allocated CUDA buffer");
    if (g_api.cuCtxSetCurrent(g_context) != 0) return throwError(env, "cuCtxSetCurrent failed");
    if (g_api.cuMemcpyHtoD(g_params, paramsCopy, kParamsBytes) != 0) return throwError(env, "cuMemcpyHtoD failed");
    if (g_api.cuMemsetD32(g_found, kNotFound, 1) != 0) return throwError(env, "cuMemsetD32 failed");

    uint32_t blocks = (count + g_threads - 1u) / g_threads;
    void *kernelParams[] = {&g_params, &g_keys, &g_found};
    if (g_api.cuLaunchKernel(g_function, blocks, 1, 1, g_threads, 1, 1, 0, nullptr, kernelParams, nullptr) != 0) {
      return throwError(env, "cuLaunchKernel failed");
    }
    if (g_api.cuCtxSynchronize() != 0) return throwError(env, "GPU dispatch failed");
    if (g_api.cuMemcpyDtoH(&found, g_found, sizeof(uint32_t)) != 0) return throwError(env, "cuMemcpyDtoH failed");
    if (found != kNotFound) {
      if (found >= count) return throwError(env, "GPU returned out-of-range counter offset");
      CUdeviceptr src = g_keys + static_cast<uint64_t>(found) * 32u;
      if (g_api.cuMemcpyDtoH(keyBytes, src, 32u) != 0) return throwError(env, "cuMemcpyDtoH key failed");
    }
  }

  if (found == kNotFound) {
    napi_value nullVal = nullptr;
    napi_get_null(env, &nullVal);
    return nullVal;
  }

  napi_value obj = nullptr;
  napi_create_object(env, &obj);
  napi_value foundVal = nullptr;
  napi_create_uint32(env, found, &foundVal);
  napi_set_named_property(env, obj, "found", foundVal);

  void *bufData = nullptr;
  napi_value keyBuf = nullptr;
  napi_create_buffer_copy(env, 32u, keyBytes, &bufData, &keyBuf);
  napi_set_named_property(env, obj, "key", keyBuf);
  return obj;
}

}  // namespace

NAPI_MODULE_INIT() {
  napi_value fnAvail = nullptr;
  napi_create_function(env, "available", NAPI_AUTO_LENGTH, Available, nullptr, &fnAvail);
  napi_set_named_property(env, exports, "available", fnAvail);

  napi_value fnInit = nullptr;
  napi_create_function(env, "init", NAPI_AUTO_LENGTH, Init, nullptr, &fnInit);
  napi_set_named_property(env, exports, "init", fnInit);

  napi_value fnRun = nullptr;
  napi_create_function(env, "runBatch", NAPI_AUTO_LENGTH, RunBatch, nullptr, &fnRun);
  napi_set_named_property(env, exports, "runBatch", fnRun);

  return exports;
}
