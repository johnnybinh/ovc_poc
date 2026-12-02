# Kế hoạch: `ovc merge`

Làm sau [rebase-plan.md](rebase-plan.md), dùng lại: `mergeBase`, `merge3`, `planMerge`,
`mergeTrees` (Phase 1), `applyTree` (Phase 2), giải quyết conflict (Phase 3), `checkout
--ours/--theirs`, `--dry-run` và phát hiện đổi tên (Phase 5).

Khác biệt chính: merge tạo **commit hai parent**, nên phải đổi định dạng commit và mọi chỗ
duyệt lịch sử ở cả client lẫn server.

## Mục tiêu

- `ovc merge <branch|commit>`: fast-forward nếu được, nếu không thì tạo merge commit.
- `ovc merge --dry-run`, `ovc merge --abort`; `ovc commit` để kết thúc sau conflict.
- `ovc pull` khi tách nhánh thì merge (`--rebase` dùng rebase).
- push, fetch, clone, log, dashboard xử lý đúng lịch sử có merge commit.

## Ngoài phạm vi

- Octopus merge; chiến lược `recursive`/`ort` khi có nhiều merge base.
- `--no-ff`, `-X ours/theirs`.
- `merge --squash` (OVC dùng `rebase --squash`).

---

## Phase 1: Commit nhiều parent

### 1.1 `client/src/storage/objects.ts`

```ts
export type Commit = {
  type: "commit";
  treeHash: string;
  parent: string | null;   // luôn là parent đầu tiên
  parents?: string[];      // chỉ ghi khi có từ 2 parent
  message: string;
  author: string;
  timestamp: number;
};
export const parentsOf = (c: Commit): string[] => c.parents ?? (c.parent ? [c.parent] : []);
```

Commit thường không ghi `parents`, nên JSON và hash của commit cũ không đổi. Merge commit:
`parents = [ours, theirs]`, `parent = ours`.

### 1.2 Sửa mọi chỗ duyệt lịch sử

| File | Chỗ | Thay đổi |
|---|---|---|
| `storage/sync.ts` | `hasAncestor` | duyệt mọi parent, có Set `seen` |
| `storage/sync.ts` | `collectReachableObjects` | dùng hàng đợi; dừng ở mọi commit tới được từ commit của remote |
| `storage/sync.ts` | `fetchHistory` | tải mọi parent; xem 1.3 |
| `storage/repository.ts` | `log` | đi theo parent đầu; in `Merge: a1b2c3d e4f5a6b` |
| `storage/repository.ts` | `resolve` | tìm prefix trong mọi nhánh và mọi parent |
| `core/merge.ts` | `mergeBase` | xem 1.4 |
| `storage/repository.ts` | kiểm tra `todo` của rebase | từ chối nếu dải có merge commit |
| `server/src/index.ts` | `parentTreeOf`, trang commit, trace | diff với parent đầu; hiển thị đủ parent |
| `server/src/index.ts` | `updateRef` | không đổi code, nhưng cần test với `hasAncestor` mới |

- `collectReachableObjects`: dừng ở đúng một commit là không đủ, vì nhánh thứ hai có thể không
  đi qua nó. Tính `remoteSet` = mọi commit tới được từ commit remote (chỉ đọc commit), rồi bỏ qua
  commit thuộc tập này. Nếu máy local không có commit của remote thì yêu cầu fetch trước.
- Sau khi sửa: `grep -rn "\.parent\b" client/src server/src`. Mỗi kết quả phải đổi sang
  `parentsOf` hoặc có lý do chỉ cần parent đầu.

### 1.3 Thứ tự lưu khi fetch

Hiện `fetchHistory` ghi một commit **trước** khi tải parent của nó, và dừng khi gặp commit đã có.
Nếu fetch bị ngắt giữa chừng, lần sau có thể coi lịch sử đã đủ trong khi còn thiếu parent.
(Kết luận từ việc đọc code, cần một test tái hiện.) Với DAG phải:

- tải và giữ các commit còn thiếu, rồi ghi theo thứ tự **parent trước, con sau**;
- tree của mỗi commit được ghi trước commit đó.

### 1.4 `mergeBase` trên DAG

Commit chung đầu tiên mà BFS gặp chưa chắc là tổ tiên chung thấp nhất. Cách làm:

1. Gom tổ tiên của `a`.
2. Duyệt từ `b`; gặp commit thuộc tập đó thì ghi làm ứng viên và không đi tiếp từ nó.
3. Loại ứng viên là tổ tiên của ứng viên khác.
4. Còn nhiều hơn một (criss-cross) thì chọn commit có `timestamp` mới nhất và in cảnh báo.
   Giới hạn: có thể conflict nhiều hơn git.

### 1.5 Tương thích

Client hoặc server cũ bỏ qua `parents`, nên fetch/push sẽ thiếu nhánh thứ hai. Nâng cấp cùng lúc
và ghi vào README.

### Test Phase 1

- Commit thường có hash giống trước khi đổi.
- Đồ thị hình thoi: `hasAncestor`, `collectReachableObjects`, `fetchHistory`, `mergeBase`.
- Sau hai lần merge liên tiếp giữa hai nhánh, base là đỉnh đã gộp lần trước.
- Criss-cross: chọn được một base hợp lệ.
- Fetch bị ngắt rồi chạy lại: lịch sử đầy đủ.
- Push merge commit lên server, clone lại, `log` và nội dung đúng.

Phase này phải xong **trước** khi bất kỳ lệnh nào tạo ra merge commit.

---

## Phase 2: Merge trong storage

### 2.1 Trạng thái

- `.ovc/MERGE_HEAD`: hash commit đang được gộp vào.
- `.ovc/MERGE_STATE.json`:
  ```json
  { "phase": "applying", "origHead": "<hash>", "theirs": "<hash>", "applying": "<tree>",
    "applied": "<tree>", "conflicts": [], "message": "Merge branch 'feature'", "remote": null }
  ```
- Ghi bằng `writeAtomic` **trước** khi `applyTree` chạm vào working copy, kể cả khi merge sạch.

### 2.2 `Repository.merge(theirs, opts)`

1. Từ chối nếu có thao tác dở hoặc có thay đổi staged. Thay đổi unstaged được giữ nếu không nằm
   trong file mà merge sẽ sửa (`applyTree` kiểm tra).
2. `theirs` là tổ tiên của HEAD → "Already up to date."
3. HEAD là tổ tiên của `theirs` → fast-forward: `applyTree` + `moveHead`.
4. `base = mergeBase(HEAD, theirs)`; `null` → từ chối.
5. `planMerge` → `fetchBlobs` → `mergeTrees(tree(base), tree(HEAD), tree(theirs))`; ghi trees.
6. `--dry-run`: in conflict và dừng, không ghi state.
7. Ghi state.
8. Sạch: `applyTree(tree(HEAD), merged)` → `writeCommit` hai parent → `moveHead` → gửi `committed`
   nếu là mount → xóa state.
9. Conflict: `applyTree(tree(HEAD), merged, { indexOverrides: conflicts → ours })`, cập nhật
   `phase: "conflict"`, `applied`, `conflicts`; in danh sách, thoát mã 1.

Nếu `applyTree` bị chặn ở bước 8 hoặc 9, xóa state và báo lỗi: chưa có gì thay đổi.

### 2.3 Kết thúc bằng `ovc commit`

- `add` và kiểm tra marker theo rebase-plan 3.1.
- `commit` khi có `MERGE_HEAD`:
  - từ chối khi `conflicts` chưa rỗng;
  - tree lấy từ index; `parents: [HEAD, MERGE_HEAD]`;
  - `-m` không bắt buộc, mặc định lấy `message` trong state. CLI hiện bắt buộc `-m`, cần nới;
  - **vẫn tạo commit khi tree trùng `tree(HEAD)`** (người dùng giữ toàn bộ bản của mình).
    `commit()` hiện trả `null` trong trường hợp này;
  - `moveHead`, gửi `committed`, xóa state.

### 2.4 `ovc merge --abort`

- `applyTree(applied, tree(origHead), { force: true })` (nếu đang `applying` thì khôi phục cả
  path của tree đó), xóa state. HEAD chưa đổi.
- Thay đổi unstaged ở file mà merge không đụng tới được giữ nguyên.
- Nếu crash sau `moveHead` nhưng chưa xóa state (HEAD đã là merge commit), chỉ xóa state.

### Test: `client/tests/merge-cmd.test.ts`

- Already up to date; fast-forward; lịch sử không liên quan bị từ chối.
- Merge sạch: commit hai parent, `log` in `Merge:`.
- Conflict → sửa → `add` → `commit` (không `-m`); state bị xóa.
- Giữ toàn bộ bản `ours`: vẫn ra merge commit.
- `commit` bị từ chối khi còn conflict; `add` bị từ chối khi còn marker.
- `merge --abort`; giữ nguyên sửa unstaged ở file không liên quan.
- Thay đổi unstaged ở file bị merge đụng tới: từ chối, không đổi gì.
- `--dry-run` không đổi gì.
- Merge hai lần liên tiếp không lặp lại conflict đã giải quyết.
- Rebase một dải có merge commit bị từ chối.

---

## Phase 3: CLI và pull

```
merge [--dry-run] <branch|commit>
merge --abort
pull [--rebase] [<remote>] [<branch>]
```

- `pull` nhận `{ status: "diverged" }` (rebase-plan Phase 6): mặc định gọi `merge` với message
  `Merge remote-tracking branch 'origin/main'`; `--rebase` gọi rebase.
- Lưu `remote` trong state để `checkout --theirs` và `--continue` tải được blob.
- Nhãn marker: tên nhánh hiện tại và tên nhánh được gộp.
- Tùy chọn, làm sau: `.ovc/refs/remotes/<remote>/<branch>` và lệnh `ovc fetch`.

## Phase 4: Server và dashboard

- Trang commit hiển thị mọi parent; diff của merge commit so với parent đầu.
- Đồ thị lịch sử (nếu có) vẽ được rẽ và gộp; tối thiểu liệt kê đủ commit.
- `server/tests/push.test.ts`: push merge commit được chấp nhận; push lịch sử không chứa commit
  hiện tại của server vẫn bị từ chối (409).
- Server không tự merge và không xử lý conflict.

## Phase 5: Mount

Theo rebase-plan Phase 7, thêm:

- Merge sạch và merge có conflict trong mount.
- Sau `commit` kết thúc merge, daemon nhận `committed` và bỏ overlay.
- Chỉ tải blob cần cho `merge3`.

---

## Lộ trình

| # | Việc | Kiểm chứng |
|---|---|---|
| 1 | 1.1, 1.2, 1.4: `parents` và duyệt lịch sử | hash cũ không đổi; test hình thoi |
| 2 | 1.3: thứ tự lưu khi fetch | test fetch bị ngắt |
| 3 | Phase 4: server | push/clone merge commit |
| 4 | Phase 2: `merge`, `commit` kết thúc, `--abort`, `--dry-run` | `merge-cmd.test.ts` xanh |
| 5 | Phase 3: CLI và `pull` | hai người sửa song song rồi `push` được |
| 6 | Phase 5: mount | test mount |

## Tiêu chí hoàn thành

- `bun test` xanh ở `client/` và `server/`; `bun check` không lỗi.
- Hash của commit thường không đổi.
- Hai người sửa song song: `ovc pull && ovc push` thành công, server có merge commit.
- `merge --abort` trả đúng working copy ở những path merge đã đụng tới.
- Sau merge chạy build và test của project: merge sạch không bảo đảm code đúng.

## Rủi ro

| Rủi ro | Cách xử lý |
|---|---|
| Sót một chỗ còn dùng `commit.parent` → mất nhánh khi push/fetch | grep ở 1.2, test hình thoi |
| Fetch dở dang làm hổng lịch sử | ghi parent trước (1.3) |
| Nhiều merge base | chọn một, cảnh báo |
| Client/server cũ | nâng cấp cùng lúc |
| `commit()` bỏ qua merge commit | xử lý riêng khi có `MERGE_HEAD` |
| Crash giữa chừng | state ghi trước mọi thay đổi |
