#include "pch.h"
#include "FridaWriter.h"
#include <fstream>
#include <filesystem>
#include <vector>
#include <climits>
#ifdef _WIN32
#include <windows.h>
#else
#include <unistd.h>
#endif
#include "Util.h"

#ifndef FRIDA_TEMPLATE_DIR
#define FRIDA_TEMPLATE_DIR "scripts"
#endif

// Dart 3.13 inlined closure captures: the context offset now depends on each function's
// type-argument flags, so there is no single value to export.
#ifdef BLUTTER_DART_SINGLE_SNAPSHOT
static constexpr intptr_t kClosureContextOffset = -1;
#else
static constexpr intptr_t kClosureContextOffset = AOT_Closure_context_offset;
#endif

static std::filesystem::path FindFridaTemplate(const char* name)
{
	std::vector<std::filesystem::path> candidates;

	// 优先按可执行文件所在目录定位，保证产物可在任意路径运行
#ifdef _WIN32
	char exePath[MAX_PATH];
	DWORD len = GetModuleFileNameA(NULL, exePath, MAX_PATH);
	if (len != 0) {
		exePath[len] = '\0';
		std::filesystem::path dir = std::filesystem::path(exePath).parent_path();
		candidates.push_back(dir / FRIDA_TEMPLATE_DIR / name);
		candidates.push_back(dir.parent_path() / FRIDA_TEMPLATE_DIR / name);
	}
#else
	char exePath[PATH_MAX];
	ssize_t len = readlink("/proc/self/exe", exePath, sizeof(exePath) - 1);
	if (len != -1) {
		exePath[len] = '\0';
		std::filesystem::path dir = std::filesystem::path(exePath).parent_path();
		candidates.push_back(dir / FRIDA_TEMPLATE_DIR / name);
		candidates.push_back(dir.parent_path() / FRIDA_TEMPLATE_DIR / name);
	}
#endif

	// 最后回退到当前工作目录
	candidates.push_back(std::filesystem::path(FRIDA_TEMPLATE_DIR) / name);

	for (const auto& c : candidates) {
		if (std::filesystem::exists(c)) {
			return c;
		}
	}
	return std::filesystem::path(FRIDA_TEMPLATE_DIR) / name;
}

#ifdef TARGET_ARCH_X64
// Emit Frida byte patterns ("aa bb cc ...") from the first bytes of known
// functions so the generated script can locate the AOT image base at runtime.
static std::string CodeAnchorPattern(uintptr_t addr, size_t len)
{
	const uint8_t* p = reinterpret_cast<const uint8_t*>(addr);
	std::string out;
	for (size_t i = 0; i < len; i++) {
		if (i)
			out += ' ';
		out += std::format("{:02x}", p[i]);
	}
	return out;
}
#endif

void FridaWriter::Create(const char* filename)
{
#ifdef TARGET_ARCH_X64
	// Flutter Windows desktop target: uncompressed tagged pointers, args via stack,
	// runtime object reading needs no heap base, only code anchors for image discovery
	std::filesystem::copy_file(FindFridaTemplate("frida.windows.template.js"), filename, std::filesystem::copy_options::overwrite_existing);
#else
	std::filesystem::copy_file(FindFridaTemplate("frida.template.js"), filename, std::filesystem::copy_options::overwrite_existing);
#endif

	std::ofstream of(filename, std::ios_base::app);

#ifdef TARGET_ARCH_X64
	{
		std::vector<const DartFunction*> fns;
		for (const auto& [addr, fn] : app.functions)
			fns.push_back(fn);
		std::sort(fns.begin(), fns.end(), [](const DartFunction* a, const DartFunction* b) {
			return a->Address() < b->Address();
		});

		std::vector<const DartFunction*> anchors;
		const size_t want = 8;
		for (const auto* fn : fns) {
			if (anchors.size() >= want)
				break;
			if (fn->Size() < 32)
				continue;
			if (!anchors.empty() && fn->Address() - anchors.back()->Address() < 0x1000)
				continue;
			anchors.push_back(fn);
		}

		of << "const PointerCompressedEnabled = false;\n";
		of << "const TaggedWordSize = 8;\n";
		of << "const CodeAnchors = [\n";
		for (const auto* fn : anchors) {
			of << std::format("\t[0x{:x}, \"{}\"],\n", fn->Address(), CodeAnchorPattern(fn->MemAddress(), 24));
		}
		of << "];\n";
	}
#endif
	of << "const ClassIdTagPos = " << kUntaggedObjectClassIdTagPos << ";\n";
	of << std::format("const ClassIdTagMask = {:#x};\n", (1 << dart::UntaggedObject::kClassIdTagSize) - 1);

	of << "const NumPredefinedCids = " << dart::kNumPredefinedCids << ";\n";
	of << "const CidObject = " << dart::kInstanceCid << ";\n";
	of << "const CidNull = " << dart::kNullCid << ";\n";
	of << "const CidSmi = " << dart::kSmiCid << ";\n";
	of << "const CidMint = " << dart::kMintCid << ";\n";
	of << "const CidDouble = " << dart::kDoubleCid << ";\n";
	of << "const CidBool = " << dart::kBoolCid << ";\n";
	of << "const CidString = " << dart::kOneByteStringCid << ";\n";
	of << "const CidTwoByteString = " << dart::kTwoByteStringCid << ";\n";
	of << "const CidArray = " << dart::kArrayCid << ";\n";
	of << "const CidGrowableArray = " << dart::kGrowableObjectArrayCid << ";\n";
	of << "const CidSet = " << dart::kSetCid << ";\n";
	of << "const CidMap = " << dart::kMapCid << ";\n";
	of << "const CidClosure = " << dart::kClosureCid << ";\n";
	of << "const CidContext = " << dart::kContextCid << ";\n";
	of << "const CidUint8Array = " << dart::kTypedDataUint8ArrayCid << ";\n";
	of << "const CidInt8Array = " << dart::kTypedDataInt8ArrayCid << ";\n";
	of << "const CidUint16Array = " << dart::kTypedDataUint16ArrayCid << ";\n";
	of << "const CidInt16Array = " << dart::kTypedDataInt16ArrayCid << ";\n";
	of << "const CidUint32Array = " << dart::kTypedDataUint32ArrayCid << ";\n";
	of << "const CidInt32Array = " << dart::kTypedDataInt32ArrayCid << ";\n";
	of << "const CidUint64Array = " << dart::kTypedDataUint64ArrayCid << ";\n";
	of << "const CidInt64Array = " << dart::kTypedDataInt64ArrayCid << ";\n";

	// Generic type arguments (resolved by the Frida template to render
	// List<int> instead of a bare List). Offsets come from the snapshot's own
	// extracted runtime offsets, so they follow the Dart version.
	of << "const TypeArgumentsLengthOffset = " << AOT_TypeArguments_length_offset << ";\n";
	of << "const TypeArgumentsTypesOffset = " << AOT_TypeArguments_types_offset << ";\n";
	of << "const TypeArgumentsOffset = " << AOT_Type_arguments_offset << ";\n";
	// Context layout: captured variables live in Context.elements[], reached through
	// the closure's context pointer. The offsets follow the snapshot's Dart version.
	of << "const ContextNumVariablesOffset = " << AOT_Context_num_variables_offset << ";\n";
	of << "const ContextParentOffset = " << AOT_Context_parent_offset << ";\n";
	of << "const ContextElementsStartOffset = " << AOT_Context_elements_start_offset << ";\n";
	of << "const ContextElementSize = " << AOT_Context_element_size << ";\n";

	of << "const TypeFlagsOffset = " << AOT_AbstractType_flags_offset << ";\n";
	of << "const TypeClassIdShift = " << (int)dart::UntaggedType::TypeStateBits::kNextBit << ";\n";
	of << "const TypeClassIdBits = " << (int)dart::UntaggedObject::ClassIdTag::bitsize() << ";\n";

	of << "const Classes = [\n";
	for (auto dartCls : app.classes) {
		if (!dartCls) {
			of << "null,\n";
			continue;
		}

		if (dartCls->Id() < dart::kNumPredefinedCids) {
			switch (dartCls->Id()) {
			case dart::kBoolCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"bool\",";
				// the bool in Dart use only 2 Immutable objects (true and false)
				//of << "tptr:" << (uint64_t)dart::Bool::True().ptr() - app.heap_base() << ",";
				//of << "fptr:" << (uint64_t)dart::Bool::False().ptr() - app.heap_base() << ",";
				// value_ offset in raw_object.h is inaccessible
				of << "valOffset:" << AOT_Instance_InstanceSize << "},\n";
				break;
			case dart::kMintCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"int\",";
				of << "valOffset:" << AOT_Mint_value_offset << "},\n";
				break;
			case dart::kDoubleCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"double\",";
				of << "valOffset:" << AOT_Double_value_offset << "},\n";
				break;
			case dart::kOneByteStringCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"String\",";
				of << "lenOffset:" << AOT_String_length_offset << ",";
				of << "dataOffset:" << AOT_OneByteString_data_offset << "},\n";
				break;
			case dart::kTwoByteStringCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"TwoByteString\",";
				of << "lenOffset:" << AOT_String_length_offset << ",";
				of << "dataOffset:" << AOT_TwoByteString_data_offset << "},\n";
				break;
			case dart::kArrayCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"List\",";
				//dart::Array::kBytesPerElement is same as a compressed pointer size
				of << "lenOffset:" << AOT_Array_length_offset << ",";
				of << "dataOffset:" << AOT_Array_data_offset << ",";
				of << "typeOffset:" << AOT_Array_type_arguments_offset << "},\n";
				break;
			case dart::kGrowableObjectArrayCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"GrowableList\",";
				of << "lenOffset:" << AOT_GrowableObjectArray_length_offset << ",";
				of << "dataOffset:" << AOT_GrowableObjectArray_data_offset << ",";
				of << "typeOffset:" << AOT_GrowableObjectArray_type_arguments_offset << "},\n";
				break;
			case dart::kSetCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"Set\",";
				of << "usedOffset:" << AOT_LinkedHashBase_used_data_offset << ",";
				of << "delOffset:" << AOT_LinkedHashBase_deleted_keys_offset << ",";
				of << "dataOffset:" << AOT_LinkedHashBase_data_offset << ",";
				of << "typeOffset:" << AOT_LinkedHashBase_type_arguments_offset << "},\n";
				break;
			case dart::kMapCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"Map\",";
				of << "usedOffset:" << AOT_LinkedHashBase_used_data_offset << ",";
				of << "delOffset:" << AOT_LinkedHashBase_deleted_keys_offset << ",";
				of << "dataOffset:" << AOT_LinkedHashBase_data_offset << ",";
				of << "typeOffset:" << AOT_LinkedHashBase_type_arguments_offset << "},\n";
				break;
			case dart::kClosureCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"Closure\",";
				of << "fnOffset:" << AOT_Closure_function_offset << ",";
				of << "contextOffset:" << kClosureContextOffset << ",";
				of << "epOffset:" << AOT_Closure_entry_point_offset << "},\n";
				break;
			case dart::kTypedDataUint8ArrayCid:
			case dart::kTypedDataUint16ArrayCid:
			case dart::kTypedDataUint32ArrayCid:
			case dart::kTypedDataUint64ArrayCid:
			case dart::kTypedDataInt8ArrayCid:
			case dart::kTypedDataInt16ArrayCid:
			case dart::kTypedDataInt32ArrayCid:
			case dart::kTypedDataInt64ArrayCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:" << Util::Quote(dartCls->Name()) << ",";
				of << "lenOffset:" << AOT_TypedDataBase_length_offset << ",";
				// current version name is "AOT_TypedData_payload_offset" but old version name is "AOT_TypedData_data_offset"
				// function from UntaggedTypedData is always same
				of << "dataOffset:" << dart::UntaggedTypedData::payload_offset() << "},\n";
				break;
			case dart::kInstanceCid:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:\"Object\",";
				of << "size:" << AOT_Instance_InstanceSize << "},\n";
				break;
			default:
				of << "{id:" << dartCls->Id() << ",";
				of << "name:" << Util::Quote(dartCls->Name()) << "},\n";
				break;
			}
		}
		else {
			of << "{";
			of << "id:" << dartCls->Id() << ",";
			of << "name:" << Util::Quote(dartCls->Name()) << ",";
			of << "fbitmap:" << dartCls->FieldBitmap() << ",";
			of << "sid:" << dartCls->Parent()->Id() << ",";
			of << "size:" << dartCls->Size() << ",";
			of << "argOffset:" << dartCls->TypeArgumentOffset();// << ",";
			of << "},\n";
		}
	}
	of << "];\n";

	// Per-closure context offsets. Dart 3.13 inlines the context into Closure.elements[],
	// so its offset depends on each function's type-argument flags and cannot be a single
	// class-level constant. Keyed by the closure entry point relative to the image base,
	// the same key the templates compute from ep - libapp/imageBase.
	of << "const ClosureContextOffsets = {\n";
	{
		std::vector<const DartFunction*> closures;
		for (const auto& [addr, fn] : app.functions) {
			if (fn->IsClosure() && fn->ClosureContextOffset() >= 0)
				closures.push_back(fn);
		}
		std::sort(closures.begin(), closures.end(), [](const DartFunction* a, const DartFunction* b) {
			return a->Address() < b->Address();
		});
		for (const auto* fn : closures) {
			// fn->Address() is already image-relative, the same value the template
			// derives from (entryPoint - imageBase).
			of << "\t\"" << std::format("{:x}", fn->Address()) << "\": "
			   << fn->ClosureContextOffset() << ",\n";
		}
	}
	of << "};\n";
}
