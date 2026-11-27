# OVC (Open Version Control) - Merkle Tree VCS Implementation Plan

## 1. Overview
Version control CLI built on Bun, using Merkle Tree data structure for change detection and snapshot management.

---

## 2. Architecture & Data Structures

### 2.1 Merkle Tree Structure
```text
           [Root Hash] (Tree: project root)
            /        \
       [Tree Hash]  [Blob Hash] (file2.txt)
         /      \
    [Blob Hash] [Blob Hash]
    (src/a.ts)  (src/b.ts)
```

- **Blob (Leaf Node)**: `SHA256(file_content)`
- **Tree (Internal Node)**: `SHA256(sorted([entry.type, entry.name, entry.hash]).join("\n"))`
- **Root Hash**: Unique identifier for entire working directory state at specific point in time.

### 2.2 Storage Layout (`.ovc/`)
```text
.ovc/
├── HEAD                     # Current active branch reference (e.g., ref: refs/heads/main)
├── config.json              # Repo configuration & metadata
├── ignore                   # Default & user ignore patterns (.ovc, node_modules, .git)
├── refs/
│   └── heads/
│       └── main             # Commit hash of branch tip
└── objects/
    ├── ab/
    │   └── cdef0123...      # Content-addressable object files (compressed/JSON)
    └── ...
```

### 2.3 Object Formats
- **Blob Object**: Raw content or `{ type: "blob", content: Buffer | string }`
- **Tree Object**:
  ```json
  {
    "type": "tree",
    "entries": [
      { "name": "index.ts", "type": "blob", "hash": "<sha256>", "size": 120 },
      { "name": "src", "type": "tree", "hash": "<sha256>", "size": 0 }
    ]
  }
  ```
- **Commit Object**:
  ```json
  {
    "type": "commit",
    "treeHash": "<sha256>",
    "parent": "<sha256> | null",
    "message": "feat: initial commit",
    "author": "User <user@example.com>",
    "timestamp": 1774688191000
  }
  ```

---

## 3. Core Algorithms

### 3.1 Merkle Tree Generation (Bottom-Up)
1. Read directory recursively while checking ignore list.
2. For each file: Compute `SHA-256(content)`, create `BlobNode`.
3. For each folder: Collect child nodes, sort deterministically by name, concatenate hashes, compute folder `SHA-256`, create `TreeNode`.
4. Root folder node forms the **Merkle Root**.

### 3.2 Change Detection (Diff Engine)
Given `Tree A` (Previous snapshot / HEAD) and `Tree B` (Current working tree):
1. If `Hash(Tree A) == Hash(Tree B)`: **Zero changes** ($O(1)$ early exit).
2. If `Hash(Tree A) != Hash(Tree B)`:
   - Match child entries by `name`.
   - In B but not A $\rightarrow$ `ADDED`.
   - In A but not B $\rightarrow$ `DELETED`.
   - In both:
     - If both are blobs and `hashA != hashB` $\rightarrow$ `MODIFIED`.
     - If both are trees and `hashA != hashB` $\rightarrow$ Recursively compare children.
     - If types mismatch $\rightarrow$ `TYPE_CHANGED`.

---

## 4. Implementation Phases

### Phase 1: Core Merkle Engine (`src/core/`)
- [x] `hash.ts`: SHA-256 calculation utility using Bun native crypto.
- [x] `ignore.ts`: Pattern matching for excluded files/dirs.
- [x] `merkle.ts`: Bottom-up tree construction from filesystem and serialization.
- [x] `diff.ts`: Recursive Merkle tree diff algorithm.

### Phase 2: Object Storage Layer (`src/storage/`)
- [x] `objects.ts`: Write/read content-addressable objects into `.ovc/objects/`.
- [x] `repository.ts`: Repository initialization, HEAD tracking, branch pointers, commit creation.

### Phase 3: CLI Commands (`src/cli/`)
- [x] `ovc init`: Initialize `.ovc` repository.
- [x] `ovc status`: Compare current Merkle Tree with HEAD commit, display changed files.
- [x] `ovc commit -m "<message>"`: Persist current Merkle tree, write commit object, update HEAD.
- [x] `ovc log`: Traversal of commit history graph via parent pointers.
- [x] `ovc diff`: Inspect changes between commits or between working tree and HEAD.

### Phase 4: Testing & Verification
- [x] Unit tests for Merkle hashing determinism.
- [x] Unit tests for change detection edge cases (deep nested folders, file renames, deletes).
- [x] End-to-end integration tests using `bun test`.
