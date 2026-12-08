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


def resolve_font_family(family):
    """Resolve an enumerated family to concrete CoreText names without font paths."""
    if sys.platform != 'darwin' or not isinstance(family, str) or family not in font_families():
        return []
    cf = ctypes.CDLL(ctypes.util.find_library('CoreFoundation'))
    ct = ctypes.CDLL(ctypes.util.find_library('CoreText'))
    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
    cf.CFStringGetCString.restype = ctypes.c_bool
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    ct.CTFontCreateWithName.argtypes = [ctypes.c_void_p, ctypes.c_double, ctypes.c_void_p]
    ct.CTFontCreateWithName.restype = ctypes.c_void_p
    for method in ('CTFontCopyFamilyName', 'CTFontCopyFullName', 'CTFontCopyPostScriptName'):
        function = getattr(ct, method)
        function.argtypes = [ctypes.c_void_p]
        function.restype = ctypes.c_void_p
    name = cf.CFStringCreateWithCString(None, family.encode('utf-8'), 0x08000100)
    if not name:
        return []
    font = None
    try:
        font = ct.CTFontCreateWithName(name, 12, None)
        if not font:
            return []
        def copy_name(method):
            value = getattr(ct, method)(font)
            if not value:
                return ''
            try:
                buffer = ctypes.create_string_buffer(4096)
                return buffer.value.decode('utf-8') if cf.CFStringGetCString(value, buffer, len(buffer), 0x08000100) else ''
            finally:
                cf.CFRelease(value)
        # CoreText silently substitutes missing fonts; never accept that fallback.
        if copy_name('CTFontCopyFamilyName').casefold() != family.casefold():
            return []
        return list(dict.fromkeys(value for value in (
            copy_name('CTFontCopyPostScriptName'), copy_name('CTFontCopyFullName'), family
        ) if value and len(value) <= 256))
    finally:
        if font:
            cf.CFRelease(font)
        cf.CFRelease(name)


if __name__ == '__main__':
    try:
        result = resolve_font_family(sys.argv[2]) if len(sys.argv) == 3 and sys.argv[1] == '--resolve' else font_families()
        print(json.dumps(result, ensure_ascii=False))
    except Exception:
        print('[]')
