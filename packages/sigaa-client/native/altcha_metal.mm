#define NAPI_VERSION 8
#include <node_api.h>

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>

namespace {

constexpr uint32_t kThreadsPerGroupCap = 256;
constexpr uint32_t kParamsBytes = 16 * 4;
constexpr uint32_t kNotFound = 0xFFFFFFFFu;

std::mutex g_mutex;
id<MTLDevice> g_device = nil;
id<MTLComputePipelineState> g_pipeline = nil;
id<MTLCommandQueue> g_queue = nil;
id<MTLBuffer> g_keys = nil;
uint32_t g_max_batch = 0;
NSUInteger g_threads = 1;
bool g_initialized = false;

napi_value throwError(napi_env env, const std::string &msg) {
  napi_throw_error(env, nullptr, msg.c_str());
  return nullptr;
}

napi_value Available(napi_env env, napi_callback_info /*info*/) {
  bool ok = false;
  @autoreleasepool {
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    ok = (device != nil);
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

  @autoreleasepool {
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    if (device == nil) {
      return throwError(env, "no Metal device on this machine");
    }

    NSString *nsSource = [[NSString alloc] initWithBytes:source.data()
                                                  length:source.size()
                                                encoding:NSUTF8StringEncoding];
    if (nsSource == nil) {
      return throwError(env, "failed to decode shaderSource as UTF-8");
    }

    NSError *error = nil;
    id<MTLLibrary> library = [device newLibraryWithSource:nsSource options:nil error:&error];
    if (library == nil) {
      std::string errMsg = error != nil ? [[error localizedDescription] UTF8String] : "unknown error";
      return throwError(env, "shader compile failed: " + errMsg);
    }

    id<MTLFunction> function = [library newFunctionWithName:@"pbkdf2"];
    if (function == nil) {
      return throwError(env, "shader missing function 'pbkdf2'");
    }

    id<MTLComputePipelineState> pipeline =
        [device newComputePipelineStateWithFunction:function error:&error];
    if (pipeline == nil) {
      std::string errMsg = error != nil ? [[error localizedDescription] UTF8String] : "unknown error";
      return throwError(env, "pipeline build failed: " + errMsg);
    }

    id<MTLCommandQueue> queue = [device newCommandQueue];
    if (queue == nil) {
      return throwError(env, "failed to create Metal command queue");
    }

    id<MTLBuffer> keys = [device newBufferWithLength:static_cast<NSUInteger>(maxBatch) * 32u
                                             options:MTLResourceStorageModeShared];
    if (keys == nil) {
      return throwError(env, "failed to allocate Metal key buffer");
    }

    NSUInteger maxThreads = [pipeline maxTotalThreadsPerThreadgroup];
    NSUInteger threads = std::min<NSUInteger>(kThreadsPerGroupCap, maxThreads);
    if (threads == 0) threads = 1;

    g_device = device;
    g_pipeline = pipeline;
    g_queue = queue;
    g_keys = keys;
    g_max_batch = maxBatch;
    g_threads = threads;
    g_initialized = true;
  }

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
    if (!g_initialized) {
      return throwError(env, "Metal backend not initialized");
    }
    if (count > g_max_batch) {
      return throwError(env, "batch count exceeds allocated Metal buffer");
    }

    @autoreleasepool {
      id<MTLBuffer> paramsBuffer = [g_device newBufferWithBytes:paramsCopy
                                                         length:kParamsBytes
                                                        options:MTLResourceStorageModeShared];
      uint32_t initFound = kNotFound;
      id<MTLBuffer> foundBuffer = [g_device newBufferWithBytes:&initFound
                                                        length:sizeof(uint32_t)
                                                       options:MTLResourceStorageModeShared];
      if (paramsBuffer == nil || foundBuffer == nil) {
        return throwError(env, "failed to allocate Metal dispatch buffers");
      }

      id<MTLCommandBuffer> command = [g_queue commandBuffer];
      if (command == nil) {
        return throwError(env, "failed to create Metal command buffer");
      }

      id<MTLComputeCommandEncoder> encoder = [command computeCommandEncoder];
      if (encoder == nil) {
        return throwError(env, "failed to create Metal compute encoder");
      }

      [encoder setComputePipelineState:g_pipeline];
      [encoder setBuffer:paramsBuffer offset:0 atIndex:0];
      [encoder setBuffer:g_keys offset:0 atIndex:1];
      [encoder setBuffer:foundBuffer offset:0 atIndex:2];
      [encoder dispatchThreads:MTLSizeMake(count, 1, 1)
         threadsPerThreadgroup:MTLSizeMake(g_threads, 1, 1)];
      [encoder endEncoding];

      [command commit];
      [command waitUntilCompleted];

      if ([command error] != nil) {
        std::string errMsg = [[[command error] localizedDescription] UTF8String];
        return throwError(env, "GPU dispatch failed: " + errMsg);
      }

      std::memcpy(&found, [foundBuffer contents], sizeof(uint32_t));
      if (found != kNotFound) {
        if (found >= count) {
          return throwError(env, "GPU returned out-of-range counter offset");
        }
        const uint8_t *keysPtr = static_cast<const uint8_t *>([g_keys contents]);
        std::memcpy(keyBytes, keysPtr + static_cast<size_t>(found) * 32u, 32u);
      }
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
