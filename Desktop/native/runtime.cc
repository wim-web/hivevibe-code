// A CLI entry point into the pinned Electron Framework, separate from the
// signed GUI executable. No Chromium app lifecycle or ELECTRON_RUN_AS_NODE.
#include <dlfcn.h>
#include <filesystem>
#include <cstdio>

namespace node { int Start(int argc, char** argv); }
namespace v8 {
class V8 {
 public:
  static bool InitializeICUDefaultLocation(const char* executable, const char* icu_data);
};
}

int main(int argc, char** argv) {
  // Resolve ICU from the loaded framework, even when a worker changes directory
  // or re-executes process.execPath from a project outside the app.
  Dl_info framework{};
  if (!dladdr(reinterpret_cast<void*>(&node::Start), &framework)) return 1;
  auto icu = std::filesystem::path(framework.dli_fname).parent_path() / "Resources/icudtl.dat";
  if (!v8::V8::InitializeICUDefaultLocation(argv[0], icu.c_str())) {
    std::fputs("Could not load Electron's ICU data.\n", stderr);
    return 1;
  }
  return node::Start(argc, argv);
}
