// Regression test for the Frida closure-capture dumper.
//
// The two js templates under scripts/ are not modules: they are concatenated by
// FridaWriter with generated constants (Classes, Cid*, Context layout). This
// test loads them with synthetic constants and a fake Dart heap, then asserts
// the JSON that getDartClosure() produces. It covers both targets because they
// differ in pointer encoding (compressed 4-byte vs absolute 8-byte) and in the
// Context layout constants.
//
// Run: node blutter/tests/test_frida_closure.js

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SCRIPTS = path.join(__dirname, '..', '..', 'scripts');

// ---------------------------------------------------------------------------
// Fake NativePointer backed by a Map of regions, so unmapped reads fail loudly
// instead of silently returning garbage.
// ---------------------------------------------------------------------------
const regions = new Map();

function ptr(v) {
    if (v instanceof NativePointer)
        return v;
    return new NativePointer(typeof v === 'bigint' ? v : Number(v));
}

class NativePointer {
    constructor(v) {
        this.v = typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v)));
    }
    add(n) { return new NativePointer(this.v + BigInt(n instanceof NativePointer ? n.v : n)); }
    sub(n) { return new NativePointer(this.v - BigInt(n instanceof NativePointer ? n.v : n)); }
    shl(n) { return new NativePointer(this.v << BigInt(n)); }
    and(n) { return new NativePointer(this.v & BigInt(n instanceof NativePointer ? n.v : n)); }
    isNull() { return this.v === 0n; }
    toInt32() { return Number(BigInt.asIntN(32, this.v)); }
    toUInt32() { return Number(BigInt.asUintN(32, this.v)); }
    // Frida: toString() => "0x..", toString(16) => bare lowercase hex.
    toString(radix) {
        return radix === 16 ? this.v.toString(16) : '0x' + this.v.toString(16);
    }
    _view(size) {
        const addr = Number(this.v);
        for (const [start, buf] of regions) {
            if (addr >= start && addr + size <= start + buf.length)
                return buf.subarray(addr - start);
        }
        throw new Error(`unmapped read size=${size} at ${this.toString()}`);
    }
    readU8() { return this._view(1).readUInt8(0); }
    readS8() { return this._view(1).readInt8(0); }
    readU16() { return this._view(2).readUInt16LE(0); }
    readS16() { return this._view(2).readInt16LE(0); }
    readU32() { return this._view(4).readUInt32LE(0); }
    readS32() { return this._view(4).readInt32LE(0); }
    readU64() { return this._view(8).readBigUInt64LE(0); }
    readS64() { return this._view(8).readBigInt64LE(0); }
    readPointer() { return new NativePointer(this._view(8).readBigUInt64LE(0)); }
    readUtf8String(n) { return this._view(n).toString('utf8', 0, n); }
    readUtf16String(n) { return this._view(n * 2).toString('utf16le', 0, n * 2); }
    readDouble() { return this._view(8).readDoubleLE(0); }
}

// ---------------------------------------------------------------------------
// Heap construction
// ---------------------------------------------------------------------------
const HEAP_BASE = 0x100000000000n;
const IMAGE_BASE = 0x140000000;

const CID_CONTEXT = 29;
const CID_CLOSURE = 57;
const CID_STRING = 94;
const CID_NULL_COMPRESSED = 172;
const CID_NULL_ABSOLUTE = 171;

function alloc(addr, size) {
    const start = Number(addr);
    const buf = Buffer.alloc(size);
    regions.set(start, buf);
    return buf;
}

function setCid(buf, cid) {
    buf.writeUInt32LE(((cid << 12) | (2 << 8)) >>> 0, 0);
}

// Dart tagged pointers: Smi is value<<1, heap object is address|1.
function tagPointer(addr) { return BigInt(addr) + 1n; }

function writeWord(buf, off, value) {
    if (typeof value === 'bigint') {
        if (buf.length >= off + 8)
            buf.writeBigUInt64LE(value, off);
        else
            buf.writeUInt32LE(Number(value & 0xffffffffn), off);
    } else if (buf.length >= off + 8) {
        buf.writeBigUInt64LE(BigInt(value), off);
    } else {
        buf.writeUInt32LE(value >>> 0, off);
    }
}

// Objects are laid out relative to either the compressed heap base or, in the
// absolute mode, the image-relative address space.
const OBJECTS = {
    null: 0x3000n,
    str: 0x4000n,
    closure: 0x1000n,
    closureEmpty: 0x1100n,
    closureNullParent: 0x1200n,
    ctx: 0x2000n,
    ctxParent: 0x2100n,
    ctxEmpty: 0x2200n,
    ctxNullParent: 0x2300n,
};

const ENTRY = 0x1156e4;

function buildHeap(mode) {
    const compressed = mode === 'compressed';
    const elemSize = compressed ? 4 : 8;
    const ctxNumVars = 8;
    const ctxParent = compressed ? 12 : 16;
    const ctxElements = compressed ? 16 : 24;
    const closureEpOffset = compressed ? 8 : 56;
    const closureCtxOffset = compressed ? 32 : 40;

    const base = compressed ? HEAP_BASE : (HEAP_BASE - HEAP_BASE + 0n);
    const addrOf = (off) => compressed ? HEAP_BASE + off : BigInt(Number(off));
    const tagged = (off) => compressed ? (off + 1n) : (addrOf(off) + 1n);

    // Null object
    const nul = alloc(addrOf(OBJECTS.null), 16);
    setCid(nul, compressed ? CID_NULL_COMPRESSED : CID_NULL_ABSOLUTE);

    // "hi"
    const str = alloc(addrOf(OBJECTS.str), 32);
    setCid(str, CID_STRING);
    writeWord(str, 8, compressed ? (2 << 1) : (2n << 1n));
    str.write('hi\0', 16, 'utf8');

    const mkClosure = (off, ctxOff) => {
        const c = alloc(addrOf(off), 0x40);
        setCid(c, CID_CLOSURE);
        writeWord(c, closureEpOffset, compressed ? (IMAGE_BASE + ENTRY) : (IMAGE_BASE + ENTRY));
        writeWord(c, closureCtxOffset, tagged(ctxOff));
    };

    const mkContext = (off, numVars, parentOff, elems) => {
        const c = alloc(addrOf(off), ctxElements + Math.max(numVars, 1) * elemSize);
        setCid(c, CID_CONTEXT);
        c.writeInt32LE(numVars, ctxNumVars);
        writeWord(c, ctxParent, tagged(parentOff));
        elems.forEach((v, i) => writeWord(c, ctxElements + i * elemSize, v));
    };

    mkClosure(OBJECTS.closure, OBJECTS.ctx);
    mkClosure(OBJECTS.closureEmpty, OBJECTS.ctxEmpty);
    mkClosure(OBJECTS.closureNullParent, OBJECTS.ctxNullParent);

    // Context with Smi 3, String "hi", Null; parent context holds Smi 7.
    mkContext(OBJECTS.ctx, 3, OBJECTS.ctxParent, [
        compressed ? (3 << 1) : (3n << 1n),
        tagged(OBJECTS.str),
        tagged(OBJECTS.null),
    ]);
    mkContext(OBJECTS.ctxParent, 1, OBJECTS.null, [
        compressed ? (7 << 1) : (7n << 1n),
    ]);
    mkContext(OBJECTS.ctxEmpty, 0, OBJECTS.null, []);
    mkContext(OBJECTS.ctxNullParent, 1, OBJECTS.null, [
        compressed ? (9 << 1) : (9n << 1n),
    ]);

    return {
        compressed, elemSize, ctxNumVars, ctxParent, ctxElements,
        entryAddr: IMAGE_BASE + ENTRY,
        // tptr is the decompressed address: heap base + offset when compressed.
        strAddr: (compressed ? HEAP_BASE + OBJECTS.str + 1n : tagged(OBJECTS.str)).toString(16),
        cls: `Classes[${CID_CLOSURE}]`,
        cidNull: compressed ? CID_NULL_COMPRESSED : CID_NULL_ABSOLUTE,
        closureCtxOffset,
    };
}

// ---------------------------------------------------------------------------
// Load a template as a script with stubs and synthetic generated constants.
// ---------------------------------------------------------------------------
function loadTemplate(file, mode) {
    const layout = buildHeap(mode);
    let src = fs.readFileSync(path.join(SCRIPTS, file), 'utf8');
    // Drop the auto-start call so loading does not touch Module/Interceptor.
    src = src.replace(/^tryLoadLibapp\(\);\s*$/m, '');
    src = src.replace(/^tryFindBase\(\);\s*$/m, '');

    const consts = `
const ClassIdTagPos = 12;
const ClassIdTagMask = 0xfffff;
const NumPredefinedCids = 176;
const CidObject = 45;
const CidNull = ${layout.cidNull};
const CidSmi = 60;
const CidMint = 61;
const CidDouble = 62;
const CidBool = 63;
const CidString = ${CID_STRING};
const CidTwoByteString = 95;
const CidArray = 90;
const CidGrowableArray = 92;
const CidSet = 88;
const CidMap = 86;
const CidClosure = ${CID_CLOSURE};
const CidContext = ${CID_CONTEXT};
const CidUint8Array = 67, CidInt8Array = 78, CidUint16Array = 75, CidInt16Array = 80;
const CidUint32Array = 76, CidInt32Array = 81, CidUint64Array = 77, CidInt64Array = 82;
const TypeArgumentsLengthOffset = ${layout.compressed ? 12 : 16};
const TypeArgumentsTypesOffset = ${layout.compressed ? 24 : 40};
const TypeArgumentsOffset = ${layout.compressed ? 32 : 40};
const TypeFlagsOffset = 16;
const TypeClassIdShift = 3;
const TypeClassIdBits = 20;
const ContextNumVariablesOffset = ${layout.ctxNumVars};
const ContextParentOffset = ${layout.ctxParent};
const ContextElementsStartOffset = ${layout.ctxElements};
const ContextElementSize = ${layout.elemSize};
const Classes = [];
Classes[${CID_CONTEXT}] = { id: ${CID_CONTEXT}, name: "Context" };
Classes[${CID_CLOSURE}] = { id: ${CID_CLOSURE}, name: "Closure",
    epOffset: ${layout.compressed ? 8 : 56}, contextOffset: ${layout.closureCtxOffset} };
Classes[60] = { id: 60, name: "_Smi" };
Classes[${CID_STRING}] = { id: ${CID_STRING}, name: "String", lenOffset: 8, dataOffset: 16 };
Classes[${layout.cidNull}] = { id: ${layout.cidNull}, name: "Null" };
Classes[45] = { id: 45, name: "Object" };
const ClosureContextOffsets = { "${ENTRY.toString(16)}": ${layout.closureCtxOffset} };

globalThis.__api = {
    Classes,
    getDartClosure,
    get ClosureContextOffsets() { return ClosureContextOffsets; },
    setHeapBase(v) { ${file.includes('windows') ? '' : 'HeapAddress = ptr(v);'} },
    set imageBase(v) { ${file.includes('windows') ? 'imageBase = v;' : ''} },
    set libapp(v) { ${file.includes('windows') ? '' : 'libapp = v;'} },
};
`;

    const sandbox = {
        ptr, NativePointer, BigInt, Buffer,
        console: { log() {}, error() {}, warn() {} },
        Module: { findBaseAddress: () => ptr(0x7000000000) },
        Process: {
            findModuleByName: () => ({ base: ptr(0x7000000000) }),
            enumerateRanges: () => [],
        },
        Memory: { scanSync: () => [] },
        Interceptor: { attach() {} },
        setTimeout() {},
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src + consts, sandbox, { filename: file });

    const api = sandbox.__api;
    if (layout.compressed)
        api.setHeapBase(HEAP_BASE);
    else
        api.imageBase = ptr(IMAGE_BASE);
    if (file.includes('windows'))
        api.imageBase = ptr(IMAGE_BASE);
    else
        api.libapp = ptr(IMAGE_BASE);

    return { api, layout };
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------
let failures = 0;
function check(label, actual, expected) {
    if (actual === expected) {
        console.log(`PASS ${label}`);
        return;
    }
    failures++;
    console.log(`FAIL ${label}\n   got: ${actual}\n   expected: ${expected}`);
}

for (const [file, mode] of [
    ['frida.template.js', 'compressed'],
    ['frida.windows.template.js', 'absolute'],
]) {
    console.log(`\n== ${file} (${mode}) ==`);
    const { api, layout } = loadTemplate(file, mode);
    const cls = api.Classes[CID_CLOSURE];
    const dump = (off) => {
        const addr = layout.compressed ? HEAP_BASE + off : BigInt(Number(off));
        return api.getDartClosure(ptr(addr), cls);
    };
    const prefix = `Closure(fn_${ENTRY.toString(16)})`;
    const full = `${prefix} {"ctx_0!Smi":3,"ctx_1!String@${layout.strAddr}":"hi","parent_ctx1":{"ctx_0!Smi":7}}`;

    check('captures + parent chain', dump(OBJECTS.closure), full);
    check('empty context omitted', dump(OBJECTS.closureEmpty), prefix);
    check('null parent not recursed', dump(OBJECTS.closureNullParent),
        `${prefix} {"ctx_0!Smi":9}`);

    // Pre-3.13 fallback: no per-function entry, offset comes from the class table.
    const saved = Object.assign({}, api.ClosureContextOffsets);
    for (const k of Object.keys(api.ClosureContextOffsets))
        delete api.ClosureContextOffsets[k];
    check('3.12 fallback via cls.contextOffset', dump(OBJECTS.closure), full);
    Object.assign(api.ClosureContextOffsets, saved);

    // No usable offset at all -> leave the closure label untouched.
    for (const k of Object.keys(api.ClosureContextOffsets))
        delete api.ClosureContextOffsets[k];
    delete cls.contextOffset;
    check('unknown layout keeps label only', dump(OBJECTS.closure), prefix);
    cls.contextOffset = layout.closureCtxOffset;
    Object.assign(api.ClosureContextOffsets, saved);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`);
process.exitCode = failures === 0 ? 0 : 1;
