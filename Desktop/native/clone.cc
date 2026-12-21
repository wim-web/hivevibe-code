// Clones a project's ignored files into a new worktree: clone SOURCE TARGET STAGING, with NUL-terminated paths on stdin.
// Prints "path\0errno\0" for each path it could not clone.
//
// clonefile(2) shares the data of a whole folder in one call, until either side changes it. Node and cp -c clone file by
// file, which takes several times as long for dependencies.
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

namespace fs = std::filesystem;
using Paths = std::vector<fs::path>;

static fs::path source, target, staging;

static bool within(const fs::path& path, const fs::path& folder) {
  auto prefix = folder.native() + "/";
  return path == folder || path.native().compare(0, prefix.size(), prefix) == 0;
}

// A CMake build of the project's own files. One inside another tool's output, such as a crate's, belongs to that tool.
static bool buildsProject(const fs::path& cache) {
  const std::string key = "CMAKE_HOME_DIRECTORY:INTERNAL=";
  std::ifstream file(cache);
  for (std::string line; std::getline(file, line);) {
    if (line.compare(0, key.size(), key) == 0) return within(line.substr(key.size()), source);
  }
  return false;
}

// Clang refuses the modules in here from any other location. Swift builds fill it again.
static bool recordsLocation(const fs::path& folder) {
  return folder.filename() == "ModuleCache" || folder.filename() == "ModuleCache.noindex";
}

// Finds what a clone must leave out because it would fail or still use the original: folders that record their own
// location, and what belongs to a running process. Returns false when that is the whole folder.
static bool scan(const fs::path& folder, bool entry, bool package, Paths& skipped) {
  if (within(folder, staging) || recordsLocation(folder)) return false;
  package = package || folder.filename() == "node_modules";
  Paths folders;
  std::error_code error;
  for (fs::directory_iterator item(folder, error), end; !error && item != end; item.increment(error)) {
    const auto& path = item->path();
    if (item->is_symlink(error)) continue;
    if (item->is_directory(error)) {
      if (entry && path.filename() == ".git") return false;
      folders.push_back(path);
    } else if (item->is_other(error) || path.extension() == ".pid") {
      skipped.push_back(path);
    } else if (!package && (path.filename() == ".git" || path.filename() == "pyvenv.cfg"
        || (path.filename() == "CMakeCache.txt" && buildsProject(path)))) {
      return false;
    }
  }
  for (const auto& path : folders) {
    auto found = skipped.size();
    if (scan(path, false, package, skipped)) continue;
    skipped.resize(found);
    skipped.push_back(path);
  }
  return true;
}

static void clone(const fs::path& from, const fs::path& to, const Paths& skipped) {
  if (std::find(skipped.begin(), skipped.end(), from) != skipped.end()) return;
  if (std::none_of(skipped.begin(), skipped.end(), [&](const auto& path) { return within(path, from); })) {
    if (clonefile(from.c_str(), to.c_str(), CLONE_NOFOLLOW)) {
      throw fs::filesystem_error("clonefile", from, std::error_code(errno, std::generic_category()));
    }
    return;
  }
  fs::create_directory(to, from);
  for (const auto& item : fs::directory_iterator(from)) clone(item.path(), to / item.path().filename(), skipped);
  if (fs::is_empty(to)) fs::remove(to);
}

static void share(const std::string& name, const fs::path& staged) {
  auto from = source / name, to = target / name;
  // The branch has a file here, or an interrupted launch already cloned it.
  if (fs::exists(fs::symlink_status(to))) return;
  // The branch has no such folder, or a link that leads elsewhere.
  std::error_code missing;
  if (fs::canonical(to.parent_path(), missing) != to.parent_path()) return;

  Paths skipped;
  auto status = fs::symlink_status(from);
  if (fs::is_directory(status)) {
    auto parents = fs::path(name).parent_path();
    if (!scan(from, true, std::find(parents.begin(), parents.end(), "node_modules") != parents.end(), skipped)) return;
  } else if (fs::is_other(status) && !fs::is_symlink(status)) {
    return;
  } else if (from.extension() == ".pid") {
    return;
  }
  clone(from, staged, skipped);
  if (!fs::exists(fs::symlink_status(staged))) return;
  // A path appears complete or not at all, and never replaces a file.
  if (renamex_np(staged.c_str(), to.c_str(), RENAME_EXCL)) {
    throw fs::filesystem_error("rename", to, std::error_code(errno, std::generic_category()));
  }
}

int main(int argc, char** argv) {
  if (argc != 4) return 2;
  source = argv[1];
  target = argv[2];
  staging = argv[3];
  size_t index = 0;
  for (std::string name; std::getline(std::cin, name, '\0'); ++index) {
    try {
      share(name, staging / std::to_string(index));
    } catch (const fs::filesystem_error& error) {
      std::cout << name << '\0' << error.code().value() << '\0';
    }
  }
}
