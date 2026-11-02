const ShowNullField = false;
const MaxDepth = 5;
var libapp = null;

function onLibappLoaded() {
    xxx("remove this line and correct the hook value");
    const fn_addr = 0xdeadbeef;
    Interceptor.attach(libapp.add(fn_addr), {
        onEnter: function () {
            init(this.context);
            let objPtr = getArg(this.context, 0);
            const [tptr, cls, values] = getTaggedObjectValue(objPtr);
            console.log(`${cls.name}@${tptr.toString().slice(2)} =`, JSON.stringify(values, null, 2));
        }
    });
}

function tryLoadLibapp() {
    try {
        libapp = Module.findBaseAddress('libapp.so');
    } catch (e) {
        if (e instanceof TypeError && e.message === "not a function") {
            libapp = Process.findModuleByName('libapp.so');
            if (libapp != null) {
                libapp = libapp.base;
            }
        } else {
            throw e;
        }
    }
    if (libapp === null)
        setTimeout(tryLoadLibapp, 500);    
    else
        onLibappLoaded();
}
tryLoadLibapp();

const PointerCompressedEnabled = true;
const CompressedWordSize = 4;
const HeapAddressReg = 'x28';
const NullReg = 'x22';
const StackReg = 'x15';

if (!PointerCompressedEnabled)
    console.error("now support only compressed pointer");

let HeapAddress = 0;
// this function must be called at least on first interception of Dart function
function init(context) {
    if (HeapAddress === 0) {
        // heap bit register value is not shifted
        HeapAddress = context[HeapAddressReg].shl(32);
    }
}

function getDartBool(ptr, cls) {
    return ptr.add(cls.valOffset).readU8() != 0;
}

function getDartMint(ptr, cls) {
    return ptr.add(cls.valOffset).readU64();
}

function getDartDouble(ptr, cls) {
    return ptr.add(cls.valOffset).readDouble();
}

function getDartString(ptr, cls) {
    const len = ptr.add(cls.lenOffset).readU32() >> 1; // Dart store string length as Smi
    return ptr.add(cls.dataOffset).readUtf8String(len);
}

function getDartTwoByteString(ptr, cls) {
    const len = ptr.add(cls.lenOffset).readU32() >> 1; // Dart store string length as Smi
    return ptr.add(cls.dataOffset).readUtf16String(len);
}


// --- Generic type arguments -------------------------------------------------
// An instance whose class declares type parameters keeps a TypeArguments
// object at cls.argOffset. TypeArguments holds a length (Smi) and an array of
// Type objects; a Type stores its class id packed into UntaggedAbstractType
// flags and its own arguments for nested generics (Map<K, V>).
function getDartTypeArgumentNames(tapPtr) {
    if (tapPtr.isNull())
        return null;
    const tap = decompressPointer(tapPtr).sub(1);
    const len = tap.add(TypeArgumentsLengthOffset).readU32() >> 1;
    if (len <= 0 || len > 32)
        return null;
    let names = [];
    for (let i = 0; i < len; i++) {
        const tptr = tap.add(TypeArgumentsTypesOffset + i * CompressedWordSize).readPointer();
        names.push(getDartTypeName(tptr));
    }
    return names;
}

function getDartTypeName(tptr) {
    try {
        if (!isHeapObject(tptr))
            return 'dynamic';
        const ptr = decompressPointer(tptr).sub(1);
        const flags = ptr.add(TypeFlagsOffset).readU32();
        const cid = (flags >>> TypeClassIdShift) & ((1 << TypeClassIdBits) - 1);
        const cls = Classes[cid];
        let name = (cls === null || cls === undefined) ? `cid_${cid}` : cls.name;
        const args = getDartTypeArgumentNames(ptr.add(TypeArgumentsOffset).readPointer());
        if (args !== null)
            name += `<${args.join(', ')}>`;
        return name;
    }
    catch (e) {
        return '?';
    }
}

// Returns a display string such as "int" or "Map<String, int>", or null.
function getDartTypeArguments(ptr, cls) {
    if (cls.argOffset === undefined || cls.argOffset < 0)
        return null;
    const args = getDartTypeArgumentNames(ptr.add(cls.argOffset).readPointer());
    return args === null ? null : args.join(', ');
}

function withTypeArguments(vals, typeArgs) {
    if (typeArgs !== null)
        Object.defineProperty(vals, 'typeArguments', { value: typeArgs, enumerable: false });
    return vals;
}

function getDartArray(ptr, cls, depthLeft, glen = null, typeArgs = null) {
    // Dart store array length as Smi
    const len = glen === null ? ptr.add(cls.lenOffset).readU32() >> 1 : glen;
    let vals = [];
    let dataPtr = ptr.add(cls.dataOffset);
    for (let i = 0; i < len; i++) {
        let dptr = dataPtr.add(i * CompressedWordSize).readPointer();
        const [tptr, ocls, fieldValue] = getTaggedObjectValue(dptr, depthLeft - 1);
        if ([CidNull, CidSmi, CidMint, CidDouble, CidBool, CidString, CidTwoByteString].includes(ocls.id)) {
            vals.push(fieldValue);
        }
        else {
            const key = `${ocls.name}@${tptr.toString().slice(2)}`;
            vals.push({key: fieldValue});
        }
    }
    return withTypeArguments(vals, typeArgs);
}

function getDartGrowableArray(ptr, cls, depthLeft) {
    const len = ptr.add(cls.lenOffset).readU32() >> 1; // Dart store array length as Smi
    const typeArgs = getDartTypeArguments(ptr, cls);
    let arrPtr = ptr.add(cls.dataOffset);
    return getDartArray(arrPtr, Classes[CidArray], depthLeft, len, typeArgs);
}

function getDartTypedArrayValues(ptr, cls, elementSize, readValFn) {
    const len = ptr.add(cls.lenOffset).readU32() >> 1;
    let dataPtr = ptr.add(cls.dataOffset);
    let vals = [];
    for (let i = 0; i < len; i++) {
        let val = readValFn(dataPtr.add(i * elementSize));
        vals.push(val);
    }
    return vals;
}

function getDartClosure(ptr, cls, depthLeft = MaxDepth) {
    let ep = ptr.add(cls.epOffset).readPointer();
    let fnName = 'unknown';
    if (libapp !== null) {
        let offset = ep.sub(libapp);
        fnName = 'fn_' + offset.toString(16);
    }
    const captured = getDartClosureCaptures(ptr, cls, depthLeft);
    if (captured === null || captured === undefined)
        return `Closure(${fnName})`;
    // Keep the entry-point label first so the output stays grep-able by fn_<hex>.
    return `Closure(${fnName}) ${JSON.stringify(captured)}`;
}

// Reads the variables a closure captured. The closure points at a Context whose
// elements[] hold the captured values; each Context also links to its parent, so
// variables captured by an enclosing function live one level up. Returns null
// when the closure captures nothing or the layout is unknown.
function getDartClosureCaptures(ptr, cls, depthLeft) {
    if (depthLeft <= 0 || typeof ContextElementsStartOffset === 'undefined')
        return null;
    const ctxPtr = getClosureContext(ptr, cls);
    if (ctxPtr === null || ctxPtr.isNull())
        return null;
    return readContextValues(ctxPtr, depthLeft, 0);
}

// A compressed pointer is a 32-bit heap offset; reading it as a word and taking
// the low 32 bits is what decompressPointer/getTaggedObjectValue expect.
function makeCompressedPointer(raw) {
    // Frida's ptr() builds a NativePointer from a JS number; keep it here so no
    // function parameter can shadow it.
    return ptr(raw);
}

function readCompressedWord(addr) {
    return makeCompressedPointer(addr.readU32());
}

// A null parent is a pointer to the Null object, not a zero word, so the parent
// link is validated by its class id.
function isContextPointer(rawPtr) {
    try {
        if (rawPtr.isNull())
            return false;
        return getObjectCid(decompressPointer(rawPtr).sub(1)) === CidContext;
    } catch (e) {
        return false;
    }
}

function readContextValues(ctxPtr, depthLeft, level) {
    if (level > 4)
        return undefined;
    const ctx = decompressPointer(ctxPtr).sub(1);
    const numVars = ctx.add(ContextNumVariablesOffset).readS32();
    if (numVars <= 0 || numVars > 4096)
        return undefined;
    let values = {};
    for (let i = 0; i < numVars; i++) {
        const slot = ctx.add(ContextElementsStartOffset + i * ContextElementSize);
        const elem = readCompressedWord(slot);
        const [tptr, ocls, fieldValue] = getTaggedObjectValue(elem, depthLeft - 1);
        if (ocls.id === CidSmi) {
            values[`ctx_${i}!Smi`] = fieldValue;
        }
        else if (ocls.id !== CidNull) {
            const typeArgs = getDartTypeArguments(decompressPointer(elem).sub(1), ocls);
            const typeSuffix = typeArgs === null ? '' : `<${typeArgs}>`;
            values[`ctx_${i}!${ocls.name}${typeSuffix}@${tptr.toString().slice(2)}`] = fieldValue;
        }
        else if (ShowNullField) {
            values[`ctx_${i}`] = fieldValue;
        }
    }
    const parentRaw = readCompressedWord(ctx.add(ContextParentOffset));
    if (isContextPointer(parentRaw)) {
        const parentValues = readContextValues(parentRaw, depthLeft - 1, level + 1);
        if (parentValues !== undefined)
            values[`parent_ctx${level + 1}`] = parentValues;
    }
    return values;
}

// Context offset of this closure (untagged). Dart 3.13 moved the context into the
// variable-length Closure.elements[] region, so the value is per function; it is
// keyed by the closure entry point relative to libapp (ClosureContextOffsets is
// appended by blutter FridaWriter).
function getClosureContextOffset(ptr, cls) {
    if (libapp === null) return -1;
    let ep = ptr.add(cls.epOffset).readPointer();
    let off = ClosureContextOffsets[ep.sub(libapp).toString(16)];
    if (off !== undefined)
        return off;
    // Before Dart 3.13 the context sits at one fixed field for every closure, and
    // the class table already carries that offset.
    return typeof cls.contextOffset === 'number' ? cls.contextOffset : -1;
}

function getClosureContext(objPtr, cls) {
    let off = getClosureContextOffset(objPtr, cls);
    if (off < 0) return null;
    // Compressed-pointer build: the context slot itself is a 32-bit heap offset.
    return makeCompressedPointer(objPtr.add(off).readU32());
}

function getDartLinkedHashData(ptr, cls, depthLeft, isMap) {
    const usedData = ptr.add(cls.usedOffset).readU32() >> 1;
    let arrPtr = ptr.add(cls.dataOffset);
    let dataCls = Classes[CidArray];

    if (isMap) {
        let result = {};
        for (let i = 0; i < usedData; i += 2) {
            try {
                let keyPtr = arrPtr.add(dataCls.dataOffset + i * CompressedWordSize).readPointer();
                let valPtr = arrPtr.add(dataCls.dataOffset + (i + 1) * CompressedWordSize).readPointer();
                const [kTptr, kCls, kVal] = getTaggedObjectValue(keyPtr, depthLeft - 1);
                const [vTptr, vCls, vVal] = getTaggedObjectValue(valPtr, depthLeft - 1);
                if (kCls.id === CidNull) continue;
                let keyStr = (kCls.id === CidString || kCls.id === CidTwoByteString) ? kVal : `${kCls.name}@${kTptr.toString().slice(2)}`;
                result[keyStr] = vVal;
            } catch(e) { break; }
        }
        return result;
    } else {
        let items = [];
        for (let i = 0; i < usedData; i++) {
            try {
                let valPtr = arrPtr.add(dataCls.dataOffset + i * CompressedWordSize).readPointer();
                const [vTptr, vCls, vVal] = getTaggedObjectValue(valPtr, depthLeft - 1);
                if (vCls.id === CidNull) continue;
                items.push(vVal);
            } catch(e) { break; }
        }
        return items;
    }
}

function getDartMap(ptr, cls, depthLeft) {
    return getDartLinkedHashData(ptr, cls, depthLeft, true);
}

function getDartSet(ptr, cls, depthLeft) {
    return getDartLinkedHashData(ptr, cls, depthLeft, false);
}

function isFieldNative(fieldBitmap, offset) {
    const idx = offset / CompressedWordSize;
    return (fieldBitmap & (1 << idx)) !== 0;
}

// tptr (tagged pointer) is only for tagged object (HeapBit in address except Smi)
// return format: value
function getObjectValue(ptr, cls, depthLeft = MaxDepth) {
    switch (cls.id) {
    case CidObject:
        console.error(`Object cid should not reach here`);
        return;
    case CidNull:
        return null;
    case CidBool:
        return getDartBool(ptr, cls);
    case CidString:
        return getDartString(ptr, cls);
    case CidTwoByteString:
        return getDartTwoByteString(ptr, cls);
    case CidMint:
        return getDartMint(ptr, cls);
    case CidDouble:
        return getDartDouble(ptr, cls);
    case CidArray:
        return getDartArray(ptr, cls, depthLeft);
    case CidGrowableArray:
        return getDartGrowableArray(ptr, cls, depthLeft);
    case CidUint8Array:
        return getDartTypedArrayValues(ptr, cls, 1, (p) => p.readU8());
    case CidInt8Array:
        return getDartTypedArrayValues(ptr, cls, 1, (p) => p.readS8());
    case CidUint16Array:
        return getDartTypedArrayValues(ptr, cls, 2, (p) => p.readU16());
    case CidInt16Array:
        return getDartTypedArrayValues(ptr, cls, 2, (p) => p.readS16());
    case CidUint32Array:
        return getDartTypedArrayValues(ptr, cls, 4, (p) => p.readU32());
    case CidInt32Array:
        return getDartTypedArrayValues(ptr, cls, 4, (p) => p.readS32());
    case CidUint64Array:
        return getDartTypedArrayValues(ptr, cls, 8, (p) => p.readU64());
    case CidInt64Array:
        return getDartTypedArrayValues(ptr, cls, 8, (p) => p.readS64());
    case CidClosure:
        return getDartClosure(ptr, cls, depthLeft);
    case CidSet:
        return getDartSet(ptr, cls, depthLeft);
    case CidMap:
        return getDartMap(ptr, cls, depthLeft);
    }

    if (cls.id < NumPredefinedCids) {
        const msg = `Unhandle class id: ${cls.id}, ${cls.name}`;
        console.log(msg);
        return msg;
    }
    
    if (depthLeft <= 0) {
        return 'no more recursive';
    }

    // find parent tree
    let parents = [];
    let scls = Classes[cls.sid];
    while (scls.id != CidObject) {
        parents.push(scls);
        scls = Classes[scls.sid];
    }
    // get value from top parent to bottom parent
    let values = {};
    while (parents.length > 0) {
        const sscls = scls;
        scls = parents.pop();
        const parentValue = getInstanceValue(ptr, scls, sscls, depthLeft);
        values[`parent!${scls.name}`] = parentValue;
    }
    const myValue = getInstanceValue(ptr, cls, scls, depthLeft);
    Object.assign(values, myValue);
    return values;
}

function getInstanceValue(ptr, cls, scls, depthLeft = MaxDepth) {
    let values = {};
    let offset = scls.size;
    while (offset < cls.size) {
        if (offset == cls.argOffset) {
            const typeArgs = getDartTypeArguments(ptr, cls);
            if (typeArgs !== null)
                values['typeArgs'] = typeArgs;
            offset += CompressedWordSize;
        }
        else if (isFieldNative(cls.fbitmap, offset)) {
            if (PointerCompressedEnabled && !isFieldNative(cls.fbitmap, offset + CompressedWordSize))
                console.error("Native type but use only 4 bytes");
            
            let val = ptr.add(offset).readU64();
            // TODO: this might not work on javascript because all number are floating pointer (except BigInt)
            // it is rare to find integer that larger than 0x1000_0000_0000_0000
            //   while double is very common because of exponent value
            // to know exact type (int or double), we have to check from register type in assembly
            if (val <= 0x1000000000000000n || val >= 0xffffffffffff0000n) {
                // it should be integer
                values[`off_${offset.toString(16)}`] = val;
            }
            else {
                val = ptr.add(offset).readDouble();
                values[`off_${offset.toString(16)}`] = val;
            }
            offset += CompressedWordSize * 2;
        }
        else {
            // object
            let dptr = ptr.add(offset).readPointer();
            const [tptr, ocls, fieldValue] = getTaggedObjectValue(dptr, depthLeft - 1);
            if (ocls.id === CidSmi) {
                values[`off_${offset.toString(16)}!Smi`] = fieldValue;
            }
            else if (ocls.id !== CidNull) {
                // Reflect the static element type (List<int>, Map<K, V>) in the key.
                const typeArgs = getDartTypeArguments(decompressPointer(dptr).sub(1), ocls);
                const typeSuffix = typeArgs === null ? '' : `<${typeArgs}>`;
                values[`off_${offset.toString(16)}!${ocls.name}${typeSuffix}@${tptr.toString().slice(2)}`] = fieldValue;
            }
            else if (ShowNullField) {
                values[`off_${offset.toString(16)}`] = fieldValue;
            }
            offset += CompressedWordSize;
        }
    }

    return values;
}

// tptr (tagged pointer) is only for tagged object (HeapBit in address except Smi)
// return format: [tptr, cls, values]
function getTaggedObjectValue(tptr, depthLeft = MaxDepth) {
    if (!isHeapObject(tptr)) {
        // smi
        // TODO: below support only compressed pointer (4 bytes)
        return [tptr, Classes[CidSmi], tptr.toInt32() >> 1];
    }

    tptr = decompressPointer(tptr);
    let ptr = tptr.sub(1);
    const cls = Classes[getObjectCid(ptr)];
    const values = getObjectValue(ptr, cls, depthLeft);
    return [tptr, cls, values];
}

function getArg(context, idx) {
    // Note: argument pointer is never compressed
    let stack = context[StackReg];
    return stack.add(8 * idx).readPointer();
}

function isHeapObject(ptr) {
    return (ptr.toInt32() & 1) == 1;
}

function getObjectTag(ptr) {
    const tag = ptr.readU64();
    const objSize = ((tag >> 8) & 0xf) * 8;
    const cid = (tag >> ClassIdTagPos) & ClassIdTagMask;
    //const hashId = (tag >> 32) & 0xffffffff;
    return [cid, objSize];
}

function getObjectCid(ptr) {
    const tag = ptr.readU32();
    return (tag >> ClassIdTagPos) & ClassIdTagMask;
}

function decompressPointer(dptr) {
    if (PointerCompressedEnabled) {
        if (HeapAddress === 0)
            console.error("Uninitialized HeapAddress");
        return HeapAddress.add(dptr.toInt32());
    }
    return dptr;
}
