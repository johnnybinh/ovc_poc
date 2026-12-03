# Plan: ovc server trên VPS theo mô hình Server + Silo + MongoDB

Trạng thái: **đang triển khai** · Cập nhật: 2026-12-03

## Tiến độ (2026-12-03)

| # | Việc | Trạng thái |
|---|---|---|
| 1 | Changeset v2 (client + api, đọc v1) | Xong: `client/src/storage/{objects,changes,repository,sync}.ts` |
| 2 | Store `fs` + `cloud` (Mongo + MinIO) | Xong: `server/src/store/*`; push đồng thời → 1 cái 409; server kiểm hash object và `fileChanges` |
| 3 | Auth, PAT, repo/member, quyền | Xong: `server/src/auth/*`, `server/src/admin.ts` |
| 4 | `ovc login`, Bearer, sửa tiền tố URL, chia lô push | Xong: `client/src/core/{auth-token,remote-client}.ts`, `sync.ts` |
| 5 | Web Next.js | Xong: `web/`, `Dockerfile.web`; E2E local (web + api + Mongo + MinIO + CLI) chạy được |
| 6 | Chart + deploy | Xong: `deploy/helm/ovc-server`, `.claude/skills/vps/scripts/deploy.sh dev|prod`; lint + dry-run server sạch |
| 7 | MinIO bucket/user/quota | **Chờ admin MinIO**: chạy `deploy/scripts/setup-silo-in-pod.sh` trên VPS |
| 8 | DNS + ingress dev | Chờ bước 7 + bản ghi Cloudflare cho 4 host |
| 9 | Prod | Chờ bước 8 |
| 10 | Dọn dẹp | Đã bỏ `server/src/dashboard.ts`, `.github/workflows/deploy-server.yml`; release `ovc` cũ chưa từng deploy |

Phần dưới là bản nháp ban đầu, giữ để tham khảo; nơi nào khác với code thì code đúng.

Đã chốt:
- **Silo** = MinIO **dùng chung** (namespace `registry`, cùng bản lilyo đang dùng), ovc có **một bucket riêng**.
- Repo có **chủ sở hữu** (owner) và thành viên có quyền; mỗi người đăng nhập bằng token riêng.

## 1. Mục tiêu

```
                        ┌─ namespace ovc-server-dev ───────────────────────────┐
Cloudflare (HTTPS) ───► │ Ingress ovc-dev.shootingstarslab.tech                │
                        │   └► Service ovc-server ─► Server (2 pod, stateless) │
  nginx-ingress ──────► │                              ├─► MongoDB (riêng)     │──┐
  (dùng chung)          └──────────────────────────────────────────────────────┘  │
                        ┌─ namespace ovc-server-prod ──────────────────────────┐  │
                        │ Ingress ovc.shootingstarslab.tech  … giống hệt dev   │──┤
                        └──────────────────────────────────────────────────────┘  │
                                                                                   ▼
                        ┌─ namespace registry (dùng chung, đã có) ──────────────────┐
                        │ MinIO  minio.registry.svc.cluster.local:9000              │
                        │   bucket ovc-objects/  ├─ dev/<repo>/…   (user ovc-dev)    │
                        │                        └─ prod/<repo>/…  (user ovc-prod)   │
                        └───────────────────────────────────────────────────────────┘
```

Kết quả mong muốn:
- Server **không giữ dữ liệu**: chạy được nhiều bản, deploy không gián đoạn.
- Cập nhật branch an toàn khi hai người push cùng lúc (hiện có race, xem `updateRef` trong `server/src/index.ts`).
- Dev và prod tách biệt: MongoDB riêng, vùng riêng trong bucket, khóa MinIO riêng.
- **Mỗi repo có owner**, có thành viên với quyền đọc/ghi; truy cập qua domain HTTPS bằng token cá nhân.
- **Nhiều repo trên một server**, URL kiểu `https://ovc.shootingstarslab.tech/<owner>/<repo>`.

Không nằm trong plan: đăng nhập bằng OAuth/SSO, Pull Request, giao diện quản lý user trên web (giai đoạn này quản lý bằng lệnh).

## 2. Hiện trạng (đã kiểm tra trên VPS và trong code)

| Hạng mục | Hiện tại |
|---|---|
| Cluster | kubeadm, node `vps-8958` (control plane) + 1 worker, không StorageClass, PV dùng hostPath |
| Ingress | ingress-nginx dùng chung (NodePort 30080/30443), domain đi qua Cloudflare, ingress chỉ nhận HTTP |
| TLS | Cloudflare lo. cert-manager có cài nhưng **chưa có ClusterIssuer** |
| Registry | `localhost:30500` (push) / `registry.shootingstarslab.tech` (pull, secret `registry-pull`) |
| MongoDB | **Chưa có** trên VPS |
| MinIO (Silo) | StatefulSet `minio` ở namespace `registry`, image `pgsty/minio`, service `minio.registry.svc.cluster.local:9000`, không có ingress. PV hostPath `/mnt/minio-data` khai báo 100Gi, **đã dùng 86G**. Bucket theo kiểu `<project>-<env>-<loại>` (`ats-core-dev-documents`, `lilyo-prod-recordings`…). lilyo truy cập qua Service ExternalName `s3-shared` |
| Ổ đĩa | 766G, đã dùng ~80% (còn ~148G) |
| Server ovc | `bun server/src/index.ts <repo>`, một repo, đọc/ghi `<repo>/.ovc` qua `client/src/storage/*`, **không có user, không có quyền** |
| Chart hiện có | `deploy/helm/ovc-server` (1 pod, hostPath `/mnt/ovc-repo`, Recreate), deploy bằng `.claude/skills/vps/scripts/deploy.sh` |

### Server đang đụng tới lưu trữ ở đâu

| Endpoint | Dùng bởi | Đọc/ghi | Quyền cần (sau thay đổi) |
|---|---|---|---|
| `GET /api/sync/ref` | `ovc push/pull/clone` | đọc ref | read |
| `POST /api/sync/check-objects` | `ovc push` | kiểm tra object | write |
| `POST /api/sync/upload-objects` | `ovc push` | ghi object (nén deflate-raw, khóa = hash) | write |
| `POST /api/sync/update-ref` | `ovc push` | CAS ref, kiểm tra fast-forward | write |
| `GET /api/objects/<hash>` | daemon (mở file), `pull`, `clone` | đọc object | read |
| `GET /api/commits`, `/api/diff`, `/api/diff-steps`, `/api/tree?rev=` | dashboard | đọc commit/tree/blob | read |
| `GET /api/status`, `POST /api/init`, `POST /api/commit`, `/api/tree` (không `rev`) | dashboard | dùng **working tree trên server**, không còn ý nghĩa khi server stateless | bỏ / thay thế |

### Client gọi server thế nào (ảnh hưởng tới URL nhiều repo)

- `client/src/storage/sync.ts` ghép `${remoteUrl}/api/...`: **giữ được** tiền tố `/<owner>/<repo>`.
- `client/src/core/remote-client.ts` (daemon tải file) dùng `new URL("/api/objects/…", remote)`: đường dẫn tuyệt đối, **làm rơi** tiền tố. Phải sửa thành ghép chuỗi như `sync.ts`.

## 3. Thiết kế

### 3.1 Ai lưu cái gì

| Thành phần | Lưu | Lý do |
|---|---|---|
| **Silo** (MinIO chung, bucket `ovc-objects`) | **Mọi object** (blob, tree, commit), đúng dạng nén hiện tại, khóa `<env>/<repoId>/<hash[0:2]>/<hash>` | Object bất biến, đặt tên theo hash, có thể lớn. Giữ nguyên định dạng thì client không phải đổi cách lưu |
| **MongoDB** (riêng mỗi namespace) | user, token, repo, quyền, ref, chỉ mục changeset + file changes, nhật ký push | Dữ liệu nhỏ, cần **cập nhật có điều kiện** và truy vấn |
| **Server** | Không lưu gì | Stateless |

`repoId` là `_id` nội bộ (không đổi khi đổi tên repo), nên đổi tên/chuyển owner không phải chép lại object.

### 3.1b Mô hình dữ liệu Changeset

Thay object `commit` hiện tại bằng **Changeset**, theo sơ đồ "Data structures":

```
Changeset ─┬─ Parents Changeset   (danh sách, 0..n)
           ├─ Author              (người viết thay đổi)
           ├─ Author Date
           ├─ Committer           (người tạo changeset)
           ├─ Filechanges         (danh sách file thay đổi so với parent đầu tiên)
           └─ ?                   → đề xuất: Message, Tree, Committer Date (xem dưới)
```

**So với hiện tại** (`Commit` trong `client/src/storage/objects.ts`):

| Trường Changeset | Hiện tại | Thay đổi |
|---|---|---|
| Parents Changeset | `parent: string \| null` (chỉ một) | `parents: string[]`. 0 = changeset đầu tiên, 1 = bình thường, ≥ 2 = **merge**. Cần cho `merge`/`rebase` trong sơ đồ "Terminal tools" |
| Author | `author: string` | `author: {name, email}`. Người **viết** thay đổi |
| Author Date | `timestamp: number` | `authorDate`: thời điểm thay đổi được viết (ms, UTC) |
| Committer | *(không có)* | `committer: {name, email}`. Người **tạo** changeset. Khác Author khi rebase, cherry-pick, hoặc commit hộ từ dashboard |
| Filechanges | *(không có; tính lúc cần bằng cách so hai cây)* | `fileChanges: [{path, status, oldHash, newHash, mode}]`, `status` ∈ `A` (thêm), `M` (sửa), `D` (xóa), `R` (đổi tên, có `oldPath`). So với `parents[0]` |
| **?** Message | `message` | giữ nguyên |
| **?** Tree | `treeHash` | **giữ nguyên, bắt buộc**: mount lười tải và `checkout` cần cây đầy đủ của changeset, không chỉ phần thay đổi |
| **?** Committer Date | *(không có)* | `commitDate`: thời điểm changeset được tạo (rebase giữ `authorDate`, đổi `commitDate`) |

Định dạng lưu (JSON, khóa theo thứ tự cố định vì hash = `sha256` của chuỗi JSON):
```json
{
  "type": "changeset", "version": 2,
  "treeHash": "…",
  "parents": ["…"],
  "author":    { "name": "…", "email": "…" }, "authorDate": 1764750000000,
  "committer": { "name": "…", "email": "…" }, "commitDate": 1764750000000,
  "message": "…",
  "fileChanges": [ { "path": "src/a.ts", "status": "M", "oldHash": "…", "newHash": "…", "mode": "100644" } ]
}
```

**Vì sao lưu `fileChanges` trong changeset dù tính lại được từ hai cây:**
- `history` (log của một file), dashboard và diff không phải tải và so hai cây cho mỗi changeset. Với repo lớn và mount lười, việc so cây buộc phải tải nhiều object tree.
- Server ghi `fileChanges` vào Mongo (collection `file_changes`) để trả lời "file này đổi ở những changeset nào" bằng một truy vấn.
- Vì nằm trong phần được hash, danh sách này không thể bị sửa sau khi push. Server **kiểm tra lại** lúc nhận (so cây của changeset với cây của `parents[0]`) và từ chối nếu không khớp.

**Tương thích với commit cũ (version 1):**
- Mã hash của commit cũ không đổi, không viết lại lịch sử. Code đọc chuyển v1 sang dạng Changeset khi đọc: `parents = parent ? [parent] : []`, `committer = author`, `authorDate = commitDate = timestamp`, `fileChanges` tính bằng `diffTrees` (chỉ khi cần).
- Changeset mới luôn ghi dạng v2. Client cũ không đọc được v2, nên client và server phải nâng cấp cùng lúc (server trả `version` ở `/healthz`, client từ chối push nếu lệch).

**Nơi trong code phải đổi** (tìm theo `parent`/`readCommit`):
- `client/src/storage/objects.ts`: kiểu `Changeset`, `readChangeset` (đọc cả v1), `writeChangeset`.
- `client/src/storage/repository.ts`: `commit()` (tạo `fileChanges`, `committer`, `commitDate`), `log()` (duyệt nhiều parent).
- `client/src/storage/sync.ts`: `hasAncestor`, `collectReachableObjects`, `fetchHistory` phải đi theo **tất cả** `parents` (duyệt đồ thị, có tập đã thăm), không chỉ một chuỗi.
- `server/src/index.ts` (`parentTreeOf`, `diffSteps`) và `server/src/dashboard.ts` (hiển thị parent): dùng `parents[0]`, hiển thị nhiều parent cho merge.
- Cấu hình người dùng: thêm email (`ovc config user.name`, `user.email`), hiện chỉ có chuỗi `author` lấy từ `OVC_AUTHOR`.

**Author/Committer và tài khoản đăng nhập:** Author và Committer là thông tin **tự khai** trong changeset (như git). Người push thật sự được server xác thực bằng token và ghi vào `pushes`. Dashboard hiện cả hai; nếu email committer khác email của user đã push thì đánh dấu "không xác minh".

### 3.2 Silo dùng chung: bucket, khóa, giới hạn

| Việc | Chi tiết |
|---|---|
| Bucket | **Một** bucket `ovc-objects`. Theo yêu cầu dùng một bucket; khác quy ước `<project>-<env>-…` của cluster, nên tách môi trường bằng tiền tố `dev/`, `prod/` |
| Tài khoản MinIO | Hai user riêng `ovc-dev`, `ovc-prod`. Policy chỉ cho `s3:GetObject/PutObject/ListBucket` trên `ovc-objects/dev/*` (hoặc `prod/*`). Không dùng khóa root của MinIO |
| Giới hạn dung lượng | `mc quota set` (hard quota) cho `ovc-objects`, ví dụ 20GiB, để ovc không làm đầy ổ của các project khác |
| Kết nối từ namespace ovc | Service ExternalName `silo` → `minio.registry.svc.cluster.local` (giống `s3-shared` của lilyo), port 9000, HTTP trong cluster |
| Ai tạo | Người quản trị MinIO, chạy **một lần** bằng `mc` với khóa root (secret `registry/minio`). Plan cung cấp script `deploy/scripts/setup-silo.sh` chỉ in ra các lệnh `mc` để người đó chạy |
| Secret trong namespace ovc | `ovc-silo`: `S3_ENDPOINT`, `S3_BUCKET=ovc-objects`, `S3_PREFIX=dev` hoặc `prod`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` |
| Sao lưu | `mc mirror ovc-objects/<env>` ra `/mnt/ovc-server-<env>-backup` (chỉ phần của ovc) |

### 3.3 Quyền sở hữu repo (ownership)

**Hiện tại:** không ai sở hữu repo. Server chỉ có một repo, ai vào được URL thì đọc và push được. Trường `author` trong commit chỉ là chữ tự khai, server không kiểm tra.

**Thiết kế mới:**

| Khái niệm | Ý nghĩa |
|---|---|
| **User** | Một người dùng ovc. Được admin tạo bằng lệnh |
| **Token** | "Chìa khóa" của user, gửi kèm mọi request (`Authorization: Bearer …`). Một user có thể có nhiều token (mỗi máy một cái), thu hồi riêng từng cái. Server chỉ lưu **hash** của token |
| **Repo** | Có đúng **một owner** (user tạo ra nó). URL `/<owner>/<repo>` |
| **Thành viên** | Owner thêm người khác vào repo với vai trò `read` hoặc `write` |
| **Admin** | Cờ trên user. Tạo/khóa user, xem mọi repo, chuyển owner |

| Vai trò | Clone, mount, pull, xem dashboard | Push | Thêm/xóa thành viên, đổi tên, xóa repo, chuyển owner |
|---|---|---|---|
| `read` | ✅ | ❌ | ❌ |
| `write` | ✅ | ✅ | ❌ |
| `owner` | ✅ | ✅ | ✅ |
| admin | ✅ | ✅ | ✅ (mọi repo) |

Repo mặc định là **riêng tư**: không phải thành viên thì nhận **404** (không lộ repo có tồn tại hay không).

Collections trong MongoDB:
```
users    { _id: userId, name (duy nhất, dùng trong URL), email, admin: bool, disabled: bool, createdAt }
tokens   { _id: sha256(token), userId, label ("macbook"), createdAt, lastUsedAt, expiresAt? }
repos    { _id: repoId, owner: userId, name, createdAt }                 // unique (owner, name)
members  { _id: {repo: repoId, user: userId}, role: "read" | "write" | "owner" }
refs     { _id: {repo: repoId, branch}, commit, updatedAt, updatedBy: userId }
changesets   { _id: {repo: repoId, hash}, version, parents: [hash], treeHash, author: {name, email}, authorDate,
               committer: {name, email}, commitDate, message, fileCount }          // index: {repo, parents}, {repo, commitDate}
file_changes { repo, changeset, path, status, oldHash, newHash, oldPath? }        // index: {repo, path, changeset}  → history theo file
pushes       { repo, userId, branch, from, to, at }                               // nhật ký: ai push gì, lúc nào (đã xác thực)
```

Cập nhật ref an toàn: `updateOne({_id: {repo, branch}, commit: expectedOld}, {$set: {commit: new, updatedBy}})`; không khớp → 409.

**Lệnh mới phía client:**
```
ovc login <url>                    # dán token, lưu vào ~/.ovc/credentials.json (quyền 600), theo host
ovc repo create <name>             # tạo repo, bạn là owner → in URL https://<host>/<bạn>/<name>
ovc repo member add <repo> <user> <read|write>
ovc repo member rm  <repo> <user>
ovc clone https://<host>/<owner>/<repo> ~/work/repo
```

**Lệnh admin** (chạy trong pod server, không qua HTTP):
```
kubectl -n ovc-server-dev exec deploy/ovc-server -- bun src/admin.ts user create <name> [--admin]   # in token một lần
kubectl -n ovc-server-dev exec deploy/ovc-server -- bun src/admin.ts token revoke <user> <label>
kubectl -n ovc-server-dev exec deploy/ovc-server -- bun src/admin.ts repo transfer <owner>/<repo> <user>
```

**Tương thích ngược:** URL không có `/<owner>/<repo>` (ví dụ `http://localhost:3000`) trỏ tới repo `default`, để `fs` store và test hiện có vẫn chạy.

### 3.4 Luồng `ovc push` sau khi đổi

1. Server đọc token → user. Kiểm tra quyền `write` trên `/<owner>/<repo>`; không đủ → 403 (hoặc 404 nếu không phải thành viên).
2. `GET …/api/sync/ref` → Mongo `refs`.
3. `check-objects` → Silo `HEAD` từng hash (gom lô, chạy song song có giới hạn).
4. `upload-objects` → Silo `PUT`. Nếu là changeset (v1 hoặc v2) → kiểm tra `fileChanges` khớp với hai cây, ghi Mongo `changesets` + `file_changes`.
5. `update-ref` → kiểm tra fast-forward bằng cách duyệt **mọi** `parents` trong Mongo `changesets`, rồi CAS `refs`, ghi `pushes`.

Daemon mở file: `GET /<owner>/<repo>/api/objects/<hash>` → kiểm tra quyền `read` → Silo `GET` → giải nén → trả về.

### 3.5 Lớp lưu trữ trong code server

Interface **chỉ dùng cho server**; client giữ nguyên `client/src/storage/*`.

```ts
// server/src/store/types.ts
interface ObjectStore { has(repo, hashes): Promise<Set<string>>; get(repo, hash): Promise<Uint8Array | null>; put(repo, hash, bytes): Promise<void>; }
interface RefStore    { read(repo, branch): Promise<string | null>; compareAndSet(repo, branch, expected, next, by): Promise<boolean>; }
interface ChangesetIndex {
  put(repo, hash, cs: Changeset): Promise<void>;                 // ghi cả file_changes
  get(repo, hash): Promise<Changeset | null>;
  log(repo, from, limit): AsyncIterable<[string, Changeset]>;   // duyệt đồ thị theo commitDate
  historyOf(repo, path, from, limit): AsyncIterable<[string, FileChange]>;
}
interface AccessStore { userByToken(token): Promise<User | null>; repo(ownerName, repoName): Promise<Repo | null>; role(repoId, userId): Promise<Role | null>; … }
```

Hai cài đặt:
- `fs`: bọc `client/src/storage/objects.ts`, một repo `default`, không kiểm tra quyền. Dùng cho chạy local và test. **Không đổi hành vi hiện tại.**
- `cloud`: Silo qua `Bun.S3Client` (có sẵn trong Bun) + MongoDB qua gói `mongodb`.

Biến môi trường: `OVC_STORE=fs|cloud`, `MONGO_URL`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_PREFIX`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`.

Endpoint working tree (`/api/init`, `/api/commit`, `/api/tree` không `rev`) trả 410 ở chế độ `cloud`; `/api/status` trả `{initialized, head}` từ Mongo; dashboard ẩn các nút tương ứng.

### 3.6 Token phía client

- `ovc` CLI (Bun) và daemon (Node) đọc token theo host từ `OVC_TOKEN` hoặc `~/.ovc/credentials.json`, gắn `Authorization: Bearer` vào **mọi** `fetch` trong `client/src/core/remote-client.ts` và `client/src/storage/sync.ts`.
- Không dùng basic auth trong URL (Node từ chối URL có user/pass, đã kiểm tra). Không dùng whitelist IP (sau Cloudflare chỉ thấy IP Cloudflare).
- Dashboard: nhập token một lần, lưu `localStorage`.

### 3.7 Kubernetes (mỗi namespace `ovc-server-dev` / `ovc-server-prod`)

| Object | Chi tiết |
|---|---|
| `Deployment ovc-server` | 2 replica, `RollingUpdate`, không volume, env từ Secret `ovc-mongo` + `ovc-silo`, probe `/healthz` (không cần token) |
| `StatefulSet mongodb` | 1 replica, `mongo:8`, bật auth, PV hostPath `/mnt/ovc-server-<env>-mongo` pin `vps-8958`, 5Gi |
| `Service` | `ovc-server:3000`, `mongodb:27017` (ClusterIP); `silo` = ExternalName → `minio.registry.svc.cluster.local` |
| `Secret` | `ovc-mongo` (mật khẩu sinh ngẫu nhiên lần đầu, không ghi đè), `ovc-silo` (khóa MinIO của env đó), `registry-pull` |
| `Ingress` | `ovc-dev.shootingstarslab.tech` / `ovc.shootingstarslab.tech`, class `nginx`, `proxy-body-size: 0`, timeout 600s |
| `NetworkPolicy` | Chỉ pod `ovc-server` được vào `mongodb`; egress của server tới `registry/minio:9000` |
| `CronJob backup` | Hằng ngày: `mongodump` + `mc mirror ovc-objects/<env>` ra `/mnt/ovc-server-<env>-backup`, giữ 7 bản |

Chart: mở rộng `deploy/helm/ovc-server` (thêm `mongodb.yaml`, `silo-service.yaml`, `backup.yaml`, `networkpolicy.yaml`), bỏ PV hostPath của server. Không dùng chart Bitnami để tránh phụ thuộc registry ngoài.

### 3.8 Deploy

`.claude/skills/vps/scripts/deploy.sh <dev|prod>`:
- `dev` → namespace/release `ovc-server-dev`, `values-dev.yaml`.
- `prod` → namespace/release `ovc-server-prod`, `values-prod.yaml`, hỏi xác nhận trước.
- Dockerfile thêm `bun install --production` cho gói `mongodb` (copy `server/package.json`, `server/bun.lock`).
- Giữ `--atomic`. PVC MongoDB có `helm.sh/resource-policy: keep`.
- Lần đầu mỗi môi trường: tạo user admin bằng `admin.ts user create <bạn> --admin`, lưu token vào trình quản lý mật khẩu.

## 4. Các giai đoạn

Mỗi giai đoạn kết thúc bằng một mốc kiểm tra được; chưa đạt thì không sang giai đoạn sau.

| # | Việc | Ở đâu | Kiểm tra (xong khi) |
|---|---|---|---|
| 0 | Chốt các câu ở mục 6 | — | Có câu trả lời |
| 1a | **Changeset v2** ở client và server (`fs` store): kiểu dữ liệu, đọc v1, `commit()` tạo `fileChanges`/`committer`/`commitDate`, duyệt nhiều parent, `ovc config user.email`, dashboard | `client/src/storage/{objects,repository,sync}.ts`, `client/src/cli/cli.ts`, `server/src/index.ts`, `server/src/dashboard.ts` | `bun test` pass; repo có commit v1 cũ + changeset v2 mới: `log`, `diff`, push, pull, clone đều đúng; `fileChanges` khớp `diffTrees` trên mọi changeset trong test; một changeset 2 parent (tạo tay trong test) duyệt và push được |
| 1b | Tách lớp lưu trữ server, cài đặt `fs` | `server/src/store/*`, `server/src/index.ts` | `bun test` ở `server/` và `client/` pass; push/clone/pull local như cũ |
| 2 | Cài đặt `cloud` (Mongo + S3) | `server/src/store/cloud.ts`, `server/package.json` | Test với Mongo + MinIO trong docker trên máy; hai push đồng thời → một cái 409, không mất commit |
| 3 | User, token, repo, quyền, URL `/<owner>/<repo>`, lệnh admin | `server/src/auth.ts`, `server/src/admin.ts`, router | Test: không token 401; không phải thành viên 404; `read` không push được (403); `write` push được; owner thêm/xóa thành viên được |
| 4 | Client: `ovc login`, `ovc repo …`, gửi token, sửa `remote-client.ts` giữ tiền tố URL, **chia lô push** | `client/src/cli/cli.ts`, `client/src/core/remote-client.ts`, `client/src/storage/sync.ts` | Clone/mount/push/pull với `https://…/<owner>/<repo>` chạy cả CLI (Bun) và daemon (Node); push repo > 100MB qua domain thành công |
| 5 | Silo: bucket `ovc-objects`, user `ovc-dev`/`ovc-prod`, policy theo tiền tố, quota | Người quản trị MinIO chạy lệnh từ `deploy/scripts/setup-silo.sh` | Khóa `ovc-dev` đọc/ghi được `ovc-objects/dev/*`, **bị từ chối** ở `prod/*` và ở bucket khác (`lilyo-*`) |
| 6 | Chart: MongoDB, Service `silo`, backup, NetworkPolicy, server stateless | `deploy/helm/ovc-server/*` | `helm lint` + `kubectl apply --dry-run=server` sạch lỗi |
| 7 | `deploy.sh dev|prod`, Dockerfile có `bun install` | `.claude/skills/vps/scripts/deploy.sh`, `Dockerfile.server` | `ovc-server-dev` có 2 pod Ready; tạo admin, `ovc login` được |
| 8 | DNS `ovc-dev` trên Cloudflare (proxy bật) | Cloudflare | `curl https://ovc-dev.shootingstarslab.tech/healthz` → 200; `/api/*` không token → 401 |
| 9 | Chuyển dữ liệu cũ (nếu đã push vào `/mnt/ovc-repo`) thành repo `<bạn>/ovc` | `deploy/scripts/migrate-fs-to-cloud.ts` | Số object và ref khớp; clone ra so sánh file giống hệt |
| 10 | Nghiệm thu dev | máy bạn | Checklist mục 5 pass |
| 11 | Prod: DNS `ovc`, `deploy.sh prod`, admin + token riêng | VPS, Cloudflare | Checklist mục 5 pass trên prod; backup + restore thử được |
| 12 | Dọn dẹp | VPS | Gỡ release `ovc` cũ và `/mnt/ovc-repo` **sau khi** có backup |

## 5. Checklist nghiệm thu (mỗi môi trường)

- [ ] `ovc login` → `ovc repo create demo` → in URL `https://<host>/<bạn>/demo`.
- [ ] `ovc clone https://<host>/<bạn>/demo ~/x` → mount được, `cat` một file → nội dung đúng.
- [ ] Sửa file → `ovc add . && ovc commit -m t && ovc push` → dashboard thấy commit, `pushes` ghi đúng user.
- [ ] Clone thứ hai → push → `ovc pull` ở bản đầu → chỉ file đổi được cập nhật.
- [ ] Hai push đồng thời → một nhận 409, lịch sử không mất.
- [ ] Không token / token đã thu hồi → 401. User không phải thành viên → 404. Thành viên `read` push → 403.
- [ ] Owner thêm user B quyền `write` → B push được; xóa B → B nhận 404.
- [ ] Xóa một pod server giữa lúc push → push lại thành công.
- [ ] `deploy.sh` lần nữa → không gián đoạn, dữ liệu còn nguyên. Restart MongoDB → dữ liệu còn nguyên.
- [ ] Khóa MinIO của dev không đọc được `ovc-objects/prod/*` và không đọc được bucket của lilyo.
- [ ] Backup CronJob tạo file; restore vào namespace thử → clone ra đúng.

## 6. Câu hỏi còn mở

1. **Ai là người quản trị MinIO** để tạo bucket, user `ovc-dev`/`ovc-prod`, policy và quota (giai đoạn 5)? MinIO thuộc hạ tầng dùng chung, không nên tự dùng khóa root.
2. **Quota** cho `ovc-objects` bao nhiêu? (Đề xuất 20GiB.) Ổ MinIO đã dùng 86G trên 100Gi khai báo.
3. **Domain:** `ovc-dev.shootingstarslab.tech` và `ovc.shootingstarslab.tech` có được không? Ai tạo record Cloudflare?
4. **Tên user** dùng trong URL lấy theo gì (tên GitHub cũ, email trước `@`…)? Ai là admin đầu tiên?
5. **Dữ liệu ở `/mnt/ovc-repo`** (nếu đã push) có chuyển sang không, và thuộc owner nào?
6. **Ô "?" trong mô hình Changeset:** plan đề xuất Message, Tree, Committer Date. Có cần thêm gì khác không (ví dụ chữ ký số, tag, liên kết issue)?
7. **Filechanges có phát hiện đổi tên (`R`) không?** Đề xuất: có, khi một file bị xóa và một file mới có cùng `newHash` trong cùng changeset. Không phát hiện đổi tên kèm sửa nội dung.

## 7. Rủi ro

| Rủi ro | Mức | Giảm thiểu |
|---|---|---|
| MinIO dùng chung đã chiếm 86G; hostPath nên con số 100Gi không phải giới hạn thật, ovc có thể ăn vào phần ổ chung (~148G trống) | **Cao** | Hard quota cho bucket; theo dõi `du /mnt/minio-data`; cảnh báo khi > 80% quota |
| Phụ thuộc MinIO của hạ tầng khác: MinIO restart/hỏng → ovc ngừng đọc/ghi file | Trung bình | Server trả 503 rõ ràng; daemon vẫn đọc được file đã cache; báo cho người quản trị MinIO biết ovc đang dùng |
| Khóa MinIO cấu hình sai → ovc đọc được bucket của lilyo/ats-core | Cao | User riêng + policy theo tiền tố; giai đoạn 5 có test từ chối truy cập |
| Mở domain trước khi có quyền → lộ mã nguồn | Cao | Ingress chỉ bật ở giai đoạn 8, sau khi giai đoạn 3–4 xong |
| Lộ token | Trung bình | Lưu hash ở server, file credentials quyền 600, thu hồi từng token, `lastUsedAt` để phát hiện token lạ |
| Cloudflare chặn request > 100MB / > 100s; `push` hiện gửi **mọi** object trong **một** request JSON base64 (+33%) | **Cao** | Giai đoạn 4 chia lô (~20MB/request). File đơn lẻ > ~75MB vẫn push qua `forward.sh` |
| MongoDB một replica trên hostPath một node | Thấp (POC) | Backup hằng ngày, tải bản sao về máy khác định kỳ |
| Đổi định dạng commit → changeset: client cũ không đọc được changeset v2 | Trung bình | Đọc được cả v1 và v2; server từ chối push từ client cũ khác phiên bản; phát hành client mới trước khi bật v2 trên server |
| Changeset gửi `fileChanges` sai (lỗi client hoặc cố ý) | Trung bình | Server kiểm tra lại với hai cây trước khi nhận, sai thì 400 |
| Client và server lệch phiên bản giao thức | Trung bình | `/healthz` trả `version`; client cảnh báo khi lệch |

## 8. Ước lượng công sức

| Giai đoạn | Ước lượng |
|---|---|
| 1a Changeset v2 (client + server + dashboard + tương thích v1) | 1.5–2 ngày |
| 1b–2 Lớp lưu trữ + cloud store + test | 1.5–2 ngày |
| 3 User, token, repo, quyền, lệnh admin | 1.5–2 ngày |
| 4 Client: login, repo, token, URL, chia lô push | 1–1.5 ngày |
| 5 Silo (phụ thuộc người quản trị MinIO) | 0.5 ngày |
| 6–7 Chart + deploy script | 1 ngày |
| 8–12 DNS, migrate, nghiệm thu dev → prod, dọn dẹp | 1 ngày |
| **Tổng** | **~8–10 ngày làm việc** |
