# Kế hoạch: lõi merge và `ovc rebase`

Làm trước [merge-plan.md](merge-plan.md). Phần lõi (Phase 1, 2) và phần xử lý conflict
(Phase 3, 5) được `ovc merge` dùng lại. Rebase không đổi định dạng commit.

## Mục tiêu

- `ovc rebase --squash <upstream>`: gộp các commit local thành **một** commit trên `<upstream>`.
- `ovc rebase <upstream>`: phát lại **từng** commit local lên `<upstream>`.
- `--continue`, `--abort`, `--skip` (`--skip` chỉ cho rebase từng commit).
- `--dry-run`, marker conflict có `base`, chọn nhanh `--ours` / `--theirs`,
  phát hiện đổi tên khi nội dung không đổi.
- `ovc pull --rebase`.
- Chạy được trong thư mục thường và trong mount. Trong mount chỉ tải blob thật sự cần.

## Ngoài phạm vi

- Rebase tương tác (`-i`), `--onto` ba tham số.
- Đổi tên file **kèm** sửa nội dung (đo độ tương đồng).
- Rebase một dải commit có merge commit (từ chối với thông báo rõ).
- Xem "Làm sau" ở cuối tài liệu.

## Quyết định thiết kế

| Quyết định | Lý do |
|---|---|
| Làm `--squash` trước | Một lần merge, không cần vòng lặp; kiểm chứng lõi và conflict sớm |
| Mặc định vẫn là phát lại từng commit | Giữ message, author; gỡ hoặc tìm lỗi theo từng commit |
| Con trỏ nhánh chỉ đổi ở bước cuối | `--abort` luôn quay về được `origHead` |
| State lưu `applied` = tree đang nằm trong working copy | Sau conflict đầu tiên, working copy không còn khớp `origHead` |
| `mergeBase` nhận hàm đọc commit | `core/` không phụ thuộc `storage/`; test bằng dữ liệu trong bộ nhớ |

---

## Phase 1: Lõi merge ba chiều

### 1.1 `mergeBase` (`client/src/core/merge.ts`)

```ts
export async function mergeBase(a: string, b: string,
  loadCommit: (hash: string) => Promise<Commit>): Promise<string | null>
```

- Đọc parent qua một helper `parentsOf(commit)` (hiện trả `[parent]`).
- Lịch sử thẳng: gom tổ tiên của `a` vào Set, đi ngược từ `b`, commit đầu tiên nằm trong Set là base.
- merge-plan Phase 1 mở rộng cho đồ thị nhiều parent.

### 1.2 `merge3` (`client/src/core/diff3.ts`)

```ts
export function merge3(base: string, ours: string, theirs: string,
  labels: { ours: string; theirs: string }): { text: string; conflict: boolean }
```

- Dùng thư viện `node-diff3` (kiểm tra nó xuất được đoạn `base`) hoặc tự viết Myers + diff3.
  Không dùng lại `computeLineDiff`.
- Marker kiểu diff3, **luôn có `base`**:
  ```
  <<<<<<< main
  timeout = 60
  ||||||| base
  timeout = 30
  =======
  timeout = 30000
  >>>>>>> 3f2a9c1 đổi sang mili giây
  ```
- Nhãn phải nói rõ phía nào, vì khi rebase `ours` là upstream. Rebase: `ours` = tên upstream,
  `theirs` = hash ngắn + dòng đầu message. Merge: tên nhánh hiện tại và nhánh được gộp.
- Hai bên sửa **hai dòng sát nhau** thường thành một vùng conflict. Đây là hành vi đúng, phải có test.
- Giữ nguyên CRLF và việc có hay không có newline cuối file.
- File nhị phân (có byte NUL trong 8 KB đầu), không phải UTF-8 hợp lệ, hoặc trên 10 MB:
  không merge dòng, báo conflict, working copy giữ bản `ours`.

### 1.3 `mergeTrees` (`client/src/core/merge.ts`)

```ts
export type Side = { hash: string; mode: number } | null;
export type Conflict = {
  path: string;
  kind: "content" | "binary" | "modify/delete" | "add/add" | "file/dir" | "rename";
  base: Side; ours: Side; theirs: Side;
};
export async function mergeTrees(
  base: string | null, ours: string, theirs: string,
  io: { load: TreeLoader;
        readBlob: (hash: string) => Promise<Uint8Array>;
        writeBlob: (bytes: Uint8Array) => Promise<string> },
  labels: { ours: string; theirs: string },
): Promise<{ tree: string; trees: Trees; conflicts: Conflict[] }>
```

| Trường hợp (so `type`, `hash`, `mode`) | Kết quả |
|---|---|
| `ours == theirs` | lấy luôn |
| `ours == base` | lấy `theirs` |
| `theirs == base` | lấy `ours` |
| `ours` và `theirs` đều là thư mục, khác nhau | đệ quy (`base` không phải thư mục thì coi là rỗng) |
| cả hai sửa cùng file | `merge3`; có conflict thì ghi blob có marker |
| một bên xóa, bên kia sửa | giữ bản đã sửa, `modify/delete` |
| cả hai thêm file khác nội dung | `merge3` với base rỗng, `add/add` |
| một bên file, bên kia thư mục (cả hai khác base) | giữ thư mục tại `path`; ghi bản file ra `path~ours` hoặc `path~theirs`, không được làm mất |
| `mode` | áp quy tắc ba chiều riêng, độc lập với nội dung |

- Subtree không cần đệ quy thì không được `load`.
- Thư mục rỗng sau merge thì bỏ khỏi tree (OVC không lưu thư mục rỗng).
- Dựng tree bằng `addTree`, trả `trees` để caller ghi bằng `writeTree`.
- Hàm không đụng working copy, index hay ref.

### 1.4 Tải đúng blob cần thiết

- Tách một bước `planMerge(base, ours, theirs, load)` trả về hash các blob cần đọc: cả ba phiên bản
  của những file bị cả hai bên sửa. Caller gọi `fetchBlobs` rồi mới gọi `mergeTrees`.
- Mount và clone lười cần bước này. Thư mục thường đã có đủ blob.

### Test: `client/tests/merge-core.test.ts`

- Mỗi dòng của bảng quy tắc là một test; thêm cả chiều đối xứng `ours`/`theirs`.
- Hai đoạn sửa cách nhau bằng dòng không đổi → sạch. Hai dòng sát nhau → conflict.
- Cùng sửa một dòng → marker đủ bốn dòng phân cách, có nội dung `base`.
- CRLF, thiếu newline cuối, file rỗng, file nhị phân.
- Đếm số lần gọi `load`: subtree trùng hash không bị đọc.
- `mergeBase`: lịch sử thẳng, hai nhánh tách, không có tổ tiên chung.

---

## Phase 2: `applyTree`

Tách từ `pullTo` trong `client/src/storage/repository.ts`.

```ts
async applyTree(fromTree: string | null, toTree: string, opts?: {
  fetchBlobs?: (hashes: string[]) => Promise<unknown>;
  force?: boolean;                 // dùng cho --abort, --skip: ghi đè, không kiểm tra dirty
  indexOverrides?: Map<string, Side>;  // path conflict: index giữ bản này, null = không có trong index
}): Promise<Update>
```

- `planUpdate(fromTree, toTree)`, kiểm tra, rồi gọi `applier` (mount) hoặc ghi đĩa, cập nhật index.
- **Kiểm tra dirty so với `fromTree`, không so với HEAD.** `statusDetailed()` hiện so với HEAD;
  khi đang rebase, HEAD vẫn là `origHead` nên mọi thứ đã phát lại sẽ bị coi là thay đổi staged.
  Cần cho `statusDetailed` nhận tree gốc làm tham số.
- Mọi kiểm tra (dirty, untracked bị đè) chạy **trước** khi ghi bất cứ file nào. Thất bại thì
  working copy, index và state giữ nguyên.
- `force` chỉ ghi đè các path trong `Update`. File ngoài danh sách đó không bị đụng tới.
- Index của path conflict đặt `mtime: 0`, để `files()` không lấy nhầm hash từ cache khi file có
  marker tình cờ cùng kích thước.
- `pullTo` gọi lại `applyTree`; hành vi pull không đổi.

Tiêu chí: toàn bộ test pull hiện có vẫn xanh.

---

## Phase 3: Trạng thái và giải quyết conflict (dùng chung với merge)

Đặt trong `client/src/storage/conflicts.ts`.

### 3.1 Đánh dấu đã giải quyết bằng `ovc add`

`add()` hiện tại cần sửa hai chỗ:

- Giải quyết bằng cách **giữ nguyên bản `ours`**: index không đổi, nhưng path vẫn phải được xóa
  khỏi `conflicts`.
- Giải quyết bằng cách **xóa file** mà index cũng không có (modify/delete với `ours` đã xóa):
  hiện `add` báo `pathspec did not match`. Path nằm trong `conflicts` phải được chấp nhận.

Quy tắc:

- Từ chối nếu file còn dòng bắt đầu bằng `<<<<<<< `, `||||||| ` hoặc `>>>>>>> `
  (`--force` để bỏ qua).
- Trong mount, file chưa mở đã có sẵn hash nên `add` không đọc nội dung. Khi path đang conflict,
  vẫn phải đọc (từ object store theo hash, hoặc từ file) để kiểm tra marker.
- `add <thư mục>` áp dụng cho mọi path conflict bên trong.
- `binary` và `file/dir` không có marker: `add` là xác nhận của người dùng.

### 3.2 `status` và `commit`

- `status`: in thao tác đang dở, commit đang phát lại, danh sách path chưa giải quyết và các lệnh
  tiếp theo. Khi đang rebase, so với tree của `head` (xem 4.1) thay vì HEAD.
- `commit` bị từ chối khi đang rebase.
- `checkout`, `pull`, `merge`, `rebase` mới đều bị từ chối khi đang có thao tác dở.

---

## Phase 4: Rebase

### 4.1 `.ovc/REBASE.json`

```json
{
  "mode": "pick",
  "phase": "running",
  "upstream": "main",
  "onto": "<hash upstream>",
  "origHead": "<hash HEAD trước rebase>",
  "branch": "feature",
  "todo": ["<C2>", "<C3>"],
  "current": "<commit đang phát lại>",
  "head": "<commit mới cuối cùng; lúc đầu = onto>",
  "applied": "<tree đã áp vào working copy; lúc đầu = tree(origHead)>",
  "conflicts": []
}
```

- `mode`: `pick` hoặc `squash`. `phase`: `running`, `conflict`, `finishing`.
- `branch` là `null` khi detached HEAD.
- Ghi bằng `writeAtomic`. Ghi **trước** thao tác đầu tiên và sau mỗi bước.
- Trước khi gọi `applyTree`, ghi thêm `applying: <tree đích>`; xong thì chuyển sang `applied`.
  Nếu crash giữa chừng, `--abort` khôi phục mọi path khác nhau giữa `origHead` với cả hai tree đó.

### 4.2 Kiểm tra chung trước khi bắt đầu

1. Không có thao tác dở; không có thay đổi staged hoặc unstaged.
2. `base = mergeBase(HEAD, upstream)`. `null` → từ chối (lịch sử không liên quan).
3. `upstream` là tổ tiên của HEAD → "Current branch is up to date." (riêng `--squash` vẫn gộp
   nếu có từ hai commit trở lên sau `upstream`).
4. HEAD là tổ tiên của `upstream` → fast-forward bằng `applyTree` + `moveHead`.
5. `todo` = commit từ `base` (không tính) đến HEAD, cũ trước mới sau. Có merge commit → từ chối.

`<upstream>` nhận tên nhánh hoặc hash. `resolve()` hiện chỉ tìm prefix trong lịch sử của HEAD,
nên commit chỉ có ở nhánh khác phải dùng hash đầy đủ cho đến khi làm merge-plan 1.2.

### 4.3 Bước A: `--squash`

1. `mergeTrees(tree(base), tree(onto), tree(HEAD))`, chạy một lần.
2. Tree kết quả trùng `tree(onto)` → chuyển nhánh về `onto`, không tạo commit.
3. Sạch → tạo một commit: `parent = onto`; `author`, `timestamp` là của người đang chạy;
   `message` lấy từ `-m`, nếu không có thì ghép message các commit trong `todo`.
4. Kết thúc theo 4.5. Conflict thì theo 4.6.

State lưu `mode: "squash"`, `current: origHead`, `todo: []` và `message`.
Lưu ý: `git` đặt tính năng này ở `merge --squash`; ở OVC đặt trong `rebase`, ghi rõ trong `--help`.

### 4.4 Bước B: phát lại từng commit

`cur = onto`. Lặp khi `todo` còn phần tử, lấy phần tử đầu làm `Ci`:

- `mergeTrees(base = tree(parent(Ci)), ours = tree(cur), theirs = tree(Ci))`.
  **`base` là parent của `Ci`, không phải merge base và không phải `Ci`.**
- `parent(Ci)` là `null` thì `base` là tree rỗng.
- Sạch và tree trùng `tree(cur)` → bỏ qua `Ci`, in thông báo.
- Sạch → `writeCommit({ ...Ci, parent: cur, treeHash })`, giữ author, message, timestamp.
- Conflict → 4.6.

Toàn bộ vòng lặp chạy trên object store; working copy không đổi khi chưa có conflict.

### 4.5 Kết thúc

1. Ghi `phase: "finishing"`.
2. `applyTree(applied, tree(cur))`.
3. `moveHead(cur)`; trong mount gửi `committed` cho daemon như lệnh `commit` đang làm.
4. Xóa `REBASE.json`.

Nếu bước 2 bị chặn (vd. file untracked), giữ state; người dùng dọn rồi chạy `--continue`.

### 4.6 Khi gặp conflict

1. `applyTree(applied, mergedTree, { indexOverrides: conflicts → ours })`.
2. Ghi `phase: "conflict"`, `current`, `head = cur`, `applied = mergedTree`, `conflicts`.
3. In danh sách file và các lệnh tiếp theo, thoát mã 1.

Nếu bước 1 bị chặn ở lần dừng đầu tiên, xóa state và báo lỗi: chưa có gì thay đổi.
Ở các lần sau, giữ state để `--continue` thử lại.

### 4.7 `--continue`, `--skip`, `--abort`

| Lệnh | Hành vi |
|---|---|
| `--continue` | Từ chối nếu còn path conflict, hoặc còn thay đổi unstaged ở file đã track. Dựng tree từ index, tạo commit (`pick`: thông tin lấy từ `current`; `squash`: theo 4.3 bước 3), bỏ qua nếu trùng `tree(head)`. Đặt `applied` = tree đó, rồi chạy tiếp vòng lặp |
| `--skip` | Chỉ `mode: pick`. `applyTree(applied, tree(head), { force: true })`, bỏ `current`, chạy tiếp (kể cả khi `todo` rỗng thì sang 4.5) |
| `--abort` | `applyTree(applied, tree(origHead), { force: true })`, xóa state. Con trỏ nhánh chưa từng đổi |

`--abort` khôi phục mọi path mà rebase đã đụng tới, bỏ cả phần sửa conflict dở dang. File mà
người dùng tự tạo và rebase không đụng tới thì được giữ lại. In rõ điều này.

### Test: `client/tests/rebase.test.ts`

Bước A:
- Gộp ba commit thành một; message mặc định và `-m`.
- Conflict → sửa → `add` → `--continue`; `--abort`.
- Dòng bị sửa rồi hoàn tác trong dải commit không gây conflict.

Bước B:
- Rebase sạch; author, message, timestamp giữ nguyên.
- Commit rỗng bị bỏ.
- **Hai lần conflict liên tiếp** → sửa lần lượt → kết quả đúng.
- `--abort` ở conflict **thứ hai** khôi phục đúng HEAD, index, working copy.
- `--skip` ở commit cuối cùng.
- Giải quyết bằng cách giữ `ours`; giải quyết bằng cách xóa file.
- `add` bị từ chối khi còn marker.
- File untracked chặn `applyTree`: không mất dữ liệu, chạy tiếp được.
- Mô phỏng crash sau khi ghi state và giữa `applyTree`: `--abort` khôi phục được.
- Detached HEAD.

---

## Phase 5: Giảm công sức xử lý conflict

Marker có `base` đã làm ở Phase 1.

### 5.1 Chọn nhanh một bên

```
ovc checkout --ours|--theirs <path>...
```

- Chỉ dùng khi đang có conflict, chỉ cho path trong danh sách. Lấy hash từ bản ghi `Conflict`.
- Phía được chọn là `null` thì xóa file.
- Blob chưa có thì `fetchBlobs`.
- Chỉ ghi đúng file đó (qua `applier` trong mount), nên không vướng giới hạn "chưa checkout được
  trong mount" của lệnh chuyển nhánh.
- Không tự đánh dấu đã giải quyết; người dùng vẫn chạy `add`.
- `--help` ghi rõ: khi rebase, `--ours` là **upstream**, `--theirs` là commit của bạn.

### 5.2 `--dry-run`

- Chạy cùng thuật toán nhưng `writeBlob` chỉ tính hash, tree giữ trong bộ nhớ (loader đọc cả
  bộ nhớ lẫn object store). Không ghi commit, ref, state, index, working copy.
- Vẫn có thể tải blob vào object store.
- In danh sách path và loại conflict.
- `pick`: dừng ở commit conflict đầu tiên và nói rõ các commit sau chưa được kiểm tra.
- `squash`: kết quả đầy đủ.

### 5.3 Phát hiện đổi tên (nội dung không đổi)

- Trước khi duyệt cây, lấy danh sách thay đổi `base→ours` và `base→theirs` (`diffTrees`).
- Là đổi tên khi một bên xóa `p` (hash `X`) và thêm `q` (hash `X`), và `X` chỉ xuất hiện một lần
  trong số path bị xóa lẫn path được thêm. Bỏ qua file rỗng.
- Bên kia sửa `p` → áp thay đổi (nội dung, mode) vào `q`.
- Hai bên đổi `p` thành hai tên khác nhau, hoặc `q` đã bị bên kia dùng → conflict `rename`.
- So trên toàn cây, nên chuyển file sang thư mục khác cũng nhận ra.
- `diffTrees` trả path của từng file nhưng không kèm hash; lấy bằng `findBlobHash` hoặc mở rộng
  `Change`. Riêng `TYPE_CHANGED` (file ↔ thư mục) chỉ trả một dòng, phải mở thư mục để lấy file bên trong.
- Chi phí tỉ lệ với số file thay đổi.

### Test

- `checkout --ours/--theirs` cho `content`, `binary`, `modify/delete`.
- `--dry-run` không làm đổi byte nào của HEAD, ref, index, working copy.
- Đổi tên + sửa; chuyển thư mục; hai file cùng hash (không đoán); đổi tên khác nhau ở hai bên.

---

## Phase 6: CLI và pull

`client/src/cli/cli.ts`, thêm vào `commands` và `USAGE`:

```
rebase [--squash [-m <msg>]] [--dry-run] <upstream>
rebase --continue | --skip | --abort
checkout --ours|--theirs <path>...
pull --rebase
add --force <file...>
```

- `pullTo` trả `{ status: "diverged" }` thay vì ném lỗi; CLI quyết định.
- `pull --rebase` gọi rebase kiểu `pick` với `fetchBlobs` của remote. `--continue` cũng phải biết
  remote để tải blob, nên lưu tên remote vào state.
- Không có `--rebase` thì giữ lỗi hiện tại, gợi ý `ovc pull --rebase`.
- Sau rebase, `push` là fast-forward nên server không cần sửa.

---

## Phase 7: Mount

Đã đọc code: `BlobStore` trong `daemon.ts` đọc object local trước khi gọi server, nên về lý thuyết
phục vụ được blob có marker. **Chưa chạy thử**; chạy thử việc này ngay từ đầu, trước Phase 2, vì cả kế hoạch cho mount dựa vào nó.

Cần kiểm tra:

- `applyUpdate` thay file và bỏ bản overlay; vì vậy kiểm tra dirty ở Phase 2 phải đúng.
- `applyUpdate` ném `EISDIR` khi chỗ ghi file đang là thư mục: test trường hợp thư mục thành file.
- Sau khi người dùng sửa file conflict, `files` trả đúng để `status` và `add` thấy.
- `--continue` và bước kết thúc gửi `committed` để daemon bỏ overlay.
- Đếm blob đã tải: chỉ gồm blob cần cho `merge3`, cộng những file người dùng tự mở.

---

## Lộ trình

| # | Việc | Kiểm chứng |
|---|---|---|
| 1 | Phase 1: `mergeBase`, `merge3`, `mergeTrees` | `merge-core.test.ts` xanh |
| 2 | Phase 2: `applyTree` | test pull cũ xanh |
| 3 | Phase 3 + 4.1, 4.2, 4.3, 4.5–4.7: `--squash` | test bước A xanh |
| 4 | Phase 4.4: phát lại từng commit, `--skip` | test bước B xanh |
| 5 | Phase 5.1, 5.2 | test checkout và dry-run |
| 6 | Phase 5.3: đổi tên | test rename |
| 7 | Phase 6: `pull --rebase` | hai người sửa song song rồi `push` được |
| 8 | Phase 7: mount | test mount và đếm blob |

CLI của mỗi lệnh được thêm ngay khi phần storage của nó xong.

## Tiêu chí hoàn thành

- `bun test` xanh ở `client/` và `server/`; `bun check` không lỗi.
- Mọi đường `--abort` trả đúng working copy ở những path rebase đã đụng tới.
- `pull --rebase && push` chạy được khi hai người sửa hai file khác nhau.
- Sau khi rebase, chạy build và test của project: merge sạch **không** bảo đảm code đúng.

## Rủi ro

| Rủi ro | Cách xử lý |
|---|---|
| Truyền sai `base` làm mất commit mà không có conflict | test bước B kiểm tra nội dung của từng commit mới |
| Mất phần sửa chưa commit | mọi kiểm tra chạy trước khi ghi; `force` chỉ dùng ở `--abort`, `--skip` |
| Crash giữa chừng | `applying` / `applied` trong state |
| Nhầm `ours` / `theirs` khi rebase | nhãn marker có tên nhánh và message |
| Đoán sai đổi tên | chỉ khớp hash duy nhất |
| Chạy hai lệnh ovc cùng lúc | chưa xử lý trong POC (chưa có khóa repo) |

## Làm sau

- **rerere:** nhớ cách đã sửa theo khóa `(base, ours, theirs)`, cho người dùng xem lại.
- **Bỏ commit đã có ở upstream** bằng cách so nội dung thay đổi (kiểu patch-id).
- **Histogram diff;** merge theo cấu trúc (JSON, AST).
- Đổi tên kèm sửa nội dung.
