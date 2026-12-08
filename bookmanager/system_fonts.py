"""Enumerate macOS font family names without requesting renderer permissions."""
import ctypes
import ctypes.util
import json
import sys


def font_families():
    if sys.platform != 'darwin':
        return []
    cf = ctypes.CDLL(ctypes.util.find_library('CoreFoundation'))
    ct = ctypes.CDLL(ctypes.util.find_library('CoreText'))
    cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
    cf.CFArrayGetCount.restype = ctypes.c_long
    cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
    cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
    cf.CFStringGetLength.argtypes = [ctypes.c_void_p]
    cf.CFStringGetLength.restype = ctypes.c_long
    cf.CFStringGetMaximumSizeForEncoding.argtypes = [ctypes.c_long, ctypes.c_uint32]
    cf.CFStringGetMaximumSizeForEncoding.restype = ctypes.c_long
    cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
    cf.CFStringGetCString.restype = ctypes.c_bool
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    ct.CTFontManagerCopyAvailableFontFamilyNames.restype = ctypes.c_void_p
    names = ct.CTFontManagerCopyAvailableFontFamilyNames()
    if not names:
        return []
    try:
        result = set()
        for index in range(cf.CFArrayGetCount(names)):
            name = cf.CFArrayGetValueAtIndex(names, index)
            size = cf.CFStringGetMaximumSizeForEncoding(cf.CFStringGetLength(name), 0x08000100) + 1
            if size <= 1 or size > 4096:
                continue
            buffer = ctypes.create_string_buffer(size)
            if cf.CFStringGetCString(name, buffer, size, 0x08000100):
                value = buffer.value.decode('utf-8')
                if value and len(value) <= 256:
                    result.add(value)
        return sorted(result, key=str.casefold)
    finally:
        cf.CFRelease(names)


if __name__ == '__main__':
    try:
        print(json.dumps(font_families(), ensure_ascii=False))
    except Exception:
        print('[]')
