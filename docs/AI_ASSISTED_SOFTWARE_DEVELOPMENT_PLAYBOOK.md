# AI-Assisted Software Development Playbook

**Phương pháp:** Business Boundary · Vertical Slice · Verification Gate · Context Checkpoint  
**Phiên bản:** 1.0  
**Phạm vi:** Phát triển mới, mở rộng tính năng, migration và refactoring phần mềm với AI.

---

## 1. Mục tiêu

Tài liệu này định nghĩa phương pháp tổ chức công việc để AI và developer có thể cùng phát triển phần mềm theo từng deliverable có thể kiểm chứng, thay vì thực hiện một yêu cầu lớn trong một lần hoặc chia nhỏ máy móc theo từng file.

Phương pháp hướng tới bốn mục tiêu: tính đúng đắn của implementation, tính nhất quán của architecture, khả năng kiểm soát regression và khả năng tiếp tục công việc khi AI mất context hoặc chuyển conversation.

Nguyên tắc cốt lõi:

> Chia công việc theo business capability và verifiable deliverable. Mỗi thay đổi phải có phạm vi, acceptance criteria, bằng chứng kiểm chứng và checkpoint rõ ràng.

Không có số lượng steps tối ưu cố định. Bốn steps trong tài liệu là cấu trúc mặc định, không phải quy định bắt buộc. Việc phân chia chỉ hỗ trợ giảm rủi ro; không tự bảo đảm code đúng.

## 2. Cấu trúc phân rã công việc

| Cấp | Đơn vị tổ chức | Câu hỏi cần trả lời |
|---|---|---|
| Project | Product/System | Hệ thống cần đạt mục tiêu nào? |
| Domain | Business Boundary | Ai sở hữu nghiệp vụ và state? |
| Phase | Business Capability | Hệ thống có thêm khả năng gì? |
| Step | Verifiable Deliverable | Kết quả nào có thể kiểm chứng độc lập? |
| Task | Implementation work | Cần sửa hoặc tạo những thành phần nào? |
| Commit | Atomic change | Thay đổi logic nào có thể review và truy vết? |
| Checkpoint | Verified context | Đã làm gì, bằng chứng nào, còn gì chưa xong? |

Ví dụ:

```text
Project: Order Management
└── Domain: Order Lifecycle
    └── Phase: Cancel Order
        ├── Step 1: Architecture & Contract Design
        ├── Step 2: Cancellation Foundation
        ├── Step 3: Consumer Integration
        └── Step 4: System Verification & Cleanup
```

Business boundary không nhất thiết là microservice, package hay repository. Một modular monolith có thể có nhiều boundaries. Với project nhỏ, bắt đầu từ các use cases và tách boundary khi ownership, invariants hoặc lý do thay đổi trở nên rõ ràng; không tạo abstraction chỉ để đáp ứng sơ đồ.

## 3. Horizontal Slice và Vertical Slice

### 3.1 Horizontal Slice — chia theo technical layer

```text
Step 1: Database
Step 2: Backend handlers
Step 3: API client
Step 4: UI
Step 5: Testing
```

Cách này phù hợp khi dựng infrastructure nền tảng có thể kiểm tra độc lập. Tuy nhiên, nếu các layer chỉ được kiểm chứng sau khi tích hợp, lỗi contract hoặc assumptions sai có thể lan sang nhiều steps.

### 3.2 Vertical Slice — chia theo business capability

```text
Capability A: Read order state
  UI → Client → Contract → Handler → Persistence → Tests
Capability B: Cancel an eligible order
  UI → Client → Contract → Handler → Persistence → Tests
Capability C: Reject an invalid cancellation
  UI → Client → Contract → Handler → Tests
```

Một vertical slice chứa những layers **thực sự cần thiết** để thực hiện và kiểm chứng một behavior. Không bắt buộc sửa UI, database hay tất cả repositories nếu capability không yêu cầu.

Ưu tiên vertical slice khi một thay đổi đi qua nhiều boundaries hoặc repositories. Có thể dùng horizontal foundation khi một dependency dùng chung là điều kiện tiên quyết và có test độc lập. Không nhầm việc tạo đủ files với việc hoàn thành một capability.

### 3.3 Quy tắc chọn kích thước step

Một step đủ nhỏ khi developer và AI có thể mô tả outcome bằng một câu, xác định phạm vi ảnh hưởng, review diff, kiểm tra failure paths và xác minh acceptance criteria. Một step đủ lớn khi tạo ra kết quả có ý nghĩa, không chỉ là một class chưa có consumer hoặc một contract chưa có implementation.

**Nên tách step** nếu có quyết định architecture chưa được xác nhận, thay đổi ownership hoặc schema có rủi ro lớn, nhiều invariants độc lập, migration cần compatibility window, hoặc không thể review/verify diff một cách đáng tin cậy.

**Nên gộp step** nếu hai phần buộc phải đồng bộ để chạy được, không có acceptance criteria độc lập, hoặc việc tách tạo quá nhiều transitional code và commits không thể build.

Ví dụ: runtime handler và typed client cho cùng một command thường nên nằm trong một foundation deliverable, cùng contract tests. Không cần ép thành hai steps riêng nếu không có lý do kỹ thuật.

## 4. Quy trình mặc định cho một phase

### Step 1 — Architecture & Contract Design

**Mục tiêu:** Chốt phạm vi và quyết định thiết kế trước khi sửa production code.

- Xác minh baseline: repository, branch, HEAD, working tree, build/test commands và existing failures.
- Audit entry points, callers, dependencies, state ownership, readers/writers, external contracts và lifecycle.
- Mô tả current flow và target flow; xác định invariants, failure paths, concurrency risks.
- Chốt request/response contracts, error codes, versioning, migration strategy, non-goals và acceptance criteria.
- Ghi ADR cho các quyết định có ảnh hưởng lâu dài; phân biệt điều đã xác minh, assumption và vấn đề cần quyết định.

**Deliverable:** Design document và implementation plan có phạm vi rõ ràng.

**Gate:** Contract và ownership nhất quán; các quyết định quan trọng được xác nhận; assumptions có phương án kiểm chứng. Chưa sửa production logic nếu phase chỉ được phép design.

### Step 2 — Foundation Implementation

**Mục tiêu:** Hoàn thành nền tảng có thể sử dụng và kiểm thử xuyên suốt những layers cần thiết.

- Implement business operation, state model, persistence và authorization phù hợp.
- Implement producer/consumer contract, typed client và dependency injection trong existing composition root.
- Bổ sung unit tests, contract tests và negative cases ngay trong step này.
- Review diff, chạy typecheck/compile và targeted tests; chạy regression suite phù hợp.

**Deliverable:** Capability foundation cùng test coverage và bằng chứng thực thi.

**Gate:** Compilation và tests liên quan pass; contract hai phía khớp; các invariants được kiểm tra. Không coi mock-only tests là bằng chứng tích hợp thật.

### Step 3 — Migration & Consumer Integration

**Mục tiêu:** Chuyển các consumers sang capability mới, bảo toàn behavior đã được chấp nhận.

- Migrate theo nhóm workflow có thể kiểm chứng; audit cả readers, writers, events, background jobs và recovery paths.
- Nếu cần, duy trì compatibility adapter/projection có owner và điều kiện loại bỏ rõ ràng.
- Phân biệt state authoritative với UI projection và cache; không để hai nguồn cùng có quyền quyết định.
- Kiểm tra empty/malformed responses, stale data, restart, migration failure và concurrent operations.
- Chạy targeted tests và regression tests cho mỗi nhóm thay đổi.

**Deliverable:** Consumers đã migrate, compatibility policy rõ ràng, regression evidence.

**Gate:** Không còn competing writers ngoài các ngoại lệ đã ghi nhận; migration có thể chạy lại an toàn; failed operation không được đánh dấu thành công. Các workflow cũ cần bảo toàn đã được kiểm chứng.

Với feature phát triển mới, step này có thể đổi tên thành Consumer Integration; không cần tự tạo legacy migration.

### Step 4 — System Verification & Cleanup

**Mục tiêu:** Xác minh behavior trên hệ thống tích hợp và đóng phase một cách có căn cứ.

- Chạy full compile, unit/contract/regression tests và production build theo project.
- Kiểm tra integration với dependencies thực tế hoặc test environment đại diện; kiểm tra lifecycle, restart, recovery và concurrency.
- Loại bỏ obsolete code chỉ khi xác minh không còn consumers và không phá compatibility.
- Review cumulative diff, update architecture docs, ADR, known issues và checkpoint.
- Xác minh HEAD sau khi push, gắn test evidence đúng commit.

**Deliverable:** Verification report, code và tài liệu tại checkpoint có thể truy vết.

**Gate:** Tất cả mandatory acceptance criteria pass hoặc có ngoại lệ được developer chấp thuận rõ ràng. Ngoại lệ không được đổi nhãn thành passed.

## 5. Execution workflow cho mỗi step

```mermaid
flowchart TD
    A[Verify current HEAD and scope] --> B[Analyze dependencies and acceptance criteria]
    B --> C[Implement code and tests]
    C --> D[Review diff]
    D --> E[Compile and execute tests]
    E --> F{Verification gate passed?}
    F -->|No| G[Fix or record blocker]
    G --> D
    F -->|Yes| H[Commit and push as authorized]
    H --> I[Verify remote HEAD and CI evidence]
    I --> J[Update context checkpoint]
```

Nếu CI chỉ chạy sau push, tạo commit trên branch kiểm chứng hoặc pull request trước, chờ kết quả rồi merge theo policy của project. Không tuyên bố verification pass chỉ vì push thành công. Commit checkpoint chưa kiểm chứng có thể hữu ích khi cần chuyển môi trường, nhưng phải được ghi nhãn rõ ràng và không được coi là release-ready.

### 5.1 Baseline và scope control

Trước khi sửa code, kiểm tra phiên bản code thực tế thay vì dựa vào conversation cũ. Xác định files và workflows chịu ảnh hưởng. Nếu working tree hoặc remote HEAD đổi trong lúc làm việc, reconcile trước khi ghi đè. Không force-push hay revert unrelated changes nếu chưa được yêu cầu.

### 5.2 Coding standards

- **Intent-Revealing Methods:** tên method mô tả nghiệp vụ và mục đích, ví dụ `resolveAccountSource()` thay vì `handleData()`.
- **Extract Method:** tách logic khi có responsibility riêng và tên có ý nghĩa; tránh chia một biểu thức đơn giản thành hàng loạt wrappers.
- **Explicit contracts:** typed inputs/outputs, runtime validation tại trust boundary, error codes rõ ràng.
- **Dependency boundaries:** inject existing ports/services khi phù hợp; không tạo router, storage abstraction hoặc HTTP client thứ hai nếu không cần.
- **Ownership:** một authoritative writer cho mỗi business state; cache và compatibility projections không có quyền quyết định độc lập.
- **Minimal scope:** sửa lỗi ngoài phạm vi khi đó là blocker trực tiếp và ghi nhận impact; những lỗi không liên quan đưa vào backlog.

### 5.3 Review diff trước khi kết thúc

Kiểm tra unintended deletions, import/signature mismatches, stale consumers, schema changes, silent catch, missing cleanup, sensitive data trong logs/DTOs, behavior changes và test fixtures. Kiểm tra cả đường success và failure. Với nhiều repositories, xác minh compatibility matrix của các commits, không chỉ từng repo riêng lẻ.

## 6. Verification Gates và Definition of Done

Gate phải dựa trên evidence thực tế, không dựa trên độ dài code, số tests được viết hoặc mức độ tự tin của AI.

| Gate | Bằng chứng tối thiểu (tùy project) |
|---|---|
| G0 — Baseline | HEAD, working tree, dependency versions, baseline failures |
| G1 — Static | Diff review, lint/typecheck/compile output |
| G2 — Unit & Contract | Test command, exit code, pass/fail/skip counts |
| G3 — Regression | Các workflows chịu ảnh hưởng được test lại |
| G4 — Integration | Real hoặc representative environment, scenarios và outcomes |
| G5 — Release readiness | Build/artifact, migration/rollback plan, approved exceptions |

Không phải step nào cũng cần G4–G5, nhưng phase triển khai production phải xác định rõ những gates bắt buộc.

### Trạng thái công việc chuẩn

| Status | Ý nghĩa |
|---|---|
| `PLANNED` | Có scope, chưa triển khai |
| `DESIGNED` | Design hoàn thành, chưa sửa production code |
| `IMPLEMENTED_UNVERIFIED` | Code đã viết nhưng chưa đủ bằng chứng test |
| `VERIFICATION_FAILED` | Đã chạy kiểm tra và có failure |
| `VERIFICATION_BLOCKED` | Không thể chạy kiểm tra do môi trường/dependency/access |
| `VERIFIED` | Mandatory gates của deliverable đã pass |
| `ACCEPTED_WITH_EXCEPTIONS` | Developer chấp thuận ngoại lệ có ghi nhận rủi ro |
| `RELEASE_READY` | Release-level gates đã được đáp ứng |

Trạng thái `VERIFIED` của unit-level deliverable không đồng nghĩa `RELEASE_READY` của toàn hệ thống.

Nếu không chạy được tests: ghi cụ thể command đã thử, lỗi quan sát được, phạm vi chưa kiểm chứng và hướng dẫn reproducing. Không báo "tests passed" khi mới viết test files. Không gán lỗi môi trường nếu chưa thực sự thử. Không tự động chuyển sang step phụ thuộc quan trọng trừ khi developer chấp thuận rủi ro.

### Definition of Done (mẫu)

- [ ] Acceptance criteria được đáp ứng và có evidence.
- [ ] Diff đúng phạm vi, dependencies và contracts đã đồng bộ.
- [ ] Compile/typecheck và mandatory tests đã chạy thành công.
- [ ] Failure paths, state transitions và cleanup được kiểm tra.
- [ ] Không có blocker chưa xử lý hoặc đã có ngoại lệ được chấp thuận.
- [ ] Documentation, commit references và context checkpoint cập nhật.

## 7. Testing strategy

Viết tests cùng implementation, không dồn toàn bộ testing đến cuối phase.

| Loại test | Kiểm chứng |
|---|---|
| Unit | Pure logic, validation, business invariants |
| Contract | Request/response shape, error semantics, version compatibility |
| Component/service | Behavior của một module với dependencies được inject |
| Integration | Interactions giữa modules, runtime, persistence và external systems |
| Regression | Behavior trước đó không bị phá vỡ ngoài thay đổi có chủ đích |
| End-to-end | User workflow xuyên suốt hệ thống |

Với stateful workflows, ưu tiên kiểm tra happy path, empty state, malformed input, unauthorized request, stale revision, duplicate request, concurrent mutation, partial failure, timeout, restart và cleanup. Chọn cases theo risk, không áp dụng mọi case một cách máy móc.

Mock dependencies giúp kiểm tra logic nhưng không chứng minh behavior của network, service worker, database hay production API thực tế. Ghi rõ loại môi trường và giới hạn của từng evidence.

Ví dụ gate report:

```yaml
step: R3.2
commit: <actual-sha>
checks:
  - command: pnpm compile
    status: NOT_RUN
    reason: <actual-blocker-if-any>
  - command: pnpm background:test
    status: NOT_RUN
  - scenario: integrated extension login
    status: NOT_RUN
status: IMPLEMENTED_UNVERIFIED
```

Mẫu trên là minh họa, không phải kết quả test thật.

## 8. Migration, compatibility và rollback

Đối với refactoring production, ưu tiên quy trình **Expand → Migrate → Contract**:

1. **Expand:** bổ sung contract/schema mới tương thích với version đang chạy.
2. **Migrate:** chuyển state và consumers có kiểm tra, xác minh empty/failed/partial migration, giữ rollback window.
3. **Contract:** loại bỏ legacy paths khi không còn consumers và compatibility window kết thúc.

Mỗi compatibility adapter phải có mục đích, owner, consumer list, expiry/removal condition và tests. Không để transitional code tồn tại vô thời hạn.

Khi thay đổi persisted schema, ghi rõ schema version, migration idempotency, recovery strategy và rollback limitations. Revert commit không tự khôi phục dữ liệu đã migrate hoặc external side effects. Nếu có destructive migration, cần backup/restore strategy được xác nhận trước.

Đối với nhiều repositories, ghi rõ commit pair hoặc compatibility range. Không giả định update hai repos là atomic. Khi cần deploy không đồng thời, giữ backward-compatible contract hoặc có rollout order và version gate.

## 9. Context Checkpoint cho AI

AI có thể mất context khi conversation dài. Source code và Git history là evidence của implementation; Markdown checkpoint lưu intent, decisions và trạng thái verification. Hai nguồn cần được đối chiếu khi bắt đầu conversation mới.

Nên duy trì một checkpoint ngắn, cập nhật theo mỗi step, cùng ADR/design docs riêng cho thông tin chi tiết. Không copy toàn bộ conversation vào checkpoint. Không đưa secrets, tokens, passwords hoặc dữ liệu nhạy cảm vào tài liệu.

### Template: `PROJECT_HANDOFF.md`

```markdown
# Project Handoff

## Project
- Goal:
- Repository / Branch:
- Verified HEAD / Commit pair:
- Architecture documents:
- Build / test commands:

## Current Architecture
- Business boundaries and responsibilities:
- Authoritative state owners:
- Dependency graph / entry points:

## Current Phase and Step
- Phase:
- Step:
- Status:
- Scope / Non-goals:
- Acceptance criteria:

## Decisions
- Decision:
- Rationale:
- Alternatives / Trade-offs:
- ADR reference:

## Changes
- Files added / modified / removed:
- Contract / schema changes:
- Consumers migrated:
- Remaining legacy consumers:
- Commit links:

## Verification Evidence
- Exact commands executed:
- Exit codes and results:
- Tests authored but NOT RUN:
- Integration scenarios executed:
- Baseline failures / new failures:
- Blockers and approved exceptions:

## Risks and Limitations
- Known issues:
- Assumptions not yet confirmed:
- Compatibility / rollout / rollback notes:

## Next Step
- Objective:
- Dependencies / gate requirements:
- Proposed changes:
- Questions requiring developer decisions:
```

## 10. Reusable phase plan template

Có thể dùng template sau trong `docs/PHASE_<ID>_PLAN.md` cho mỗi business capability.

```markdown
# Phase <ID> — <Business Capability>

## Goal
What observable behavior should exist after this phase?

## Scope and Non-goals
- In scope:
- Out of scope:

## Current State
- Baseline HEAD:
- Existing workflows:
- Dependencies and consumers:
- Known problems:

## Target Design
- Ownership:
- Contracts and error semantics:
- State model and invariants:
- Migration / compatibility:

## Implementation Roadmap
| Step | Deliverable | Acceptance criteria | Required gates |
|---|---|---|---|
| 1 | Architecture & design | ... | Design review |
| 2 | Foundation | ... | Compile, unit, contract |
| 3 | Consumer integration | ... | Regression, integration |
| 4 | System verification | ... | Full required gates |

## Risks and Decisions
- Risk / mitigation:
- Decision / rationale:

## Completion
- Evidence:
- Commits:
- Remaining blockers:
- Status:
```

## 11. Ví dụ thực tế: Platform Login State Management

Giả sử hệ thống đang quản lý login mode trong nhiều legacy storage keys, một số keys chứa cả string và object, và UI cùng background có thể ghi đè state.

**Business boundary:** Platform Management.  
**Capability:** Quản lý login mode và selected account độc lập theo platform.  
**Non-goals:** Không migrate physical proxy/cookie execution trong phase này.

| Step | Deliverable | Acceptance criteria |
|---|---|---|
| 1 | Audit và contract design | Xác định state owner, tất cả readers/writers trong scope, migration policy và trạng thái lỗi |
| 2 | State foundation + typed client | GET state hoạt động xuyên suốt; source binding, empty state, invalid response được test |
| 3 | Migration + consumer integration | Legacy data hợp lệ migrate an toàn; đổi platform không làm mất cấu hình platform khác; không còn competing writers trong scope |
| 4 | System verification | Restart, recovery, logout và cross-platform isolation được xác minh; cleanup an toàn |

State model minh họa:

```typescript
type PlatformLoginState = {
  platform: PlatformId;
  mode: "auto" | "manual" | null;
  selectedAccountId: string | null;
  status: "unconfigured" | "configuring" | "ready" | "reconciliation_required";
  revision: number;
};
```

`ready` cần định nghĩa chính xác theo contract, ví dụ local resource setup đã được xác nhận; không đồng nghĩa remote platform authentication đã thành công. Đây là thiết kế minh họa, không phải contract bắt buộc cho mọi project.

## 12. Prompt mẫu dùng cho AI

### 12.1 Khởi tạo project hoặc phase mới

```text
Áp dụng AI_ASSISTED_SOFTWARE_DEVELOPMENT_PLAYBOOK.md cho project này.

Project goal: <goal>
Repository: <repo>
Branch: <branch>
Business capability: <capability>
Constraints: <scope, coding standards, deployment constraints>

Xác minh baseline và audit current architecture trước.
Chia phase theo verifiable deliverables, ưu tiên vertical slices.
Đề xuất design, contracts, state ownership, acceptance criteria và verification gates.
Không sửa production code trong bước design nếu chưa được yêu cầu.
Ghi rõ assumptions và các quyết định cần tôi xác nhận.
```

### 12.2 Implement một step

```text
Thực hiện <phase / step> theo playbook và phase plan hiện tại.

1. Kiểm tra HEAD, working tree và checkpoint; không dựa hoàn toàn vào chat cũ.
2. Xác định impact, dependencies, scope và acceptance criteria.
3. Implement code và tests liên quan trong cùng deliverable.
4. Review diff, chạy compile và mandatory tests nếu có môi trường.
5. Sửa failures thuộc scope; báo blocker và evidence thực tế nếu không thể verify.
6. Commit/push theo quyền và branch policy đã thống nhất; xác minh remote HEAD.
7. Cập nhật checkpoint với changes, decisions, test results và next step.

Tuân thủ Intent-Revealing Methods, Extract Method và existing business boundaries.
Không broad refactor ngoài phạm vi. Không tuyên bố tests pass nếu chưa chạy.
Không tự động chuyển phase khi mandatory gate chưa pass.
```

### 12.3 Tiếp tục conversation mới

```text
Đọc AI_ASSISTED_SOFTWARE_DEVELOPMENT_PLAYBOOK.md và PROJECT_HANDOFF.md.
Kiểm tra HEAD thực tế trên tất cả repositories liên quan và đối chiếu checkpoint.
Tóm tắt current architecture, completed deliverables, actual verification evidence,
blockers và next step. Nếu code mới đã thay đổi, reconcile trước khi tiếp tục.
Tiếp tục đúng phạm vi đã được thống nhất, không hỏi lại thông tin đã có.
```

### 12.4 Kiểm tra độc lập trước khi đóng phase

```text
Thực hiện verification gate cho <phase / step>.
Audit cumulative diff và contract consistency; kiểm tra cả success và failure paths.
Chạy các commands và scenarios bắt buộc trong phase plan.
Báo chính xác exit code, pass/fail/skip, commit được test và môi trường.
Phân biệt static review, mocked tests và real integration tests.
Sửa các regression trong phạm vi được phép, cập nhật checkpoint.
Nếu chưa đủ evidence, ghi IMPLEMENTED_UNVERIFIED, VERIFICATION_FAILED hoặc
VERIFICATION_BLOCKED, không đánh dấu phase hoàn thành verification.
```

## 13. Áp dụng theo quy mô project

| Quy mô | Cách áp dụng |
|---|---|
| Small feature / bugfix | Gộp design, implementation và verification trong một deliverable; checkpoint ngắn |
| Medium capability | Dùng 3–4 steps mặc định, gates tại từng step |
| Large migration | Nhiều vertical slices, ADR, versioned contracts, rollout/rollback plan |
| Multi-repository system | Contract compatibility matrix, phối hợp commits và integration gates |

Các con số chỉ là gợi ý. Điều quan trọng là mỗi step có ý nghĩa, phạm vi kiểm soát được và verification phù hợp với risk.

## 14. Quy tắc tổng kết

1. Organize by Business Boundary.
2. Deliver by Business Capability.
3. Prefer Vertical Slices over isolated technical layers.
4. Define acceptance criteria before implementation.
5. Implement tests alongside behavior.
6. Verify early and repeatedly, with actual evidence.
7. Keep commits atomic and contracts compatible.
8. Record decisions, risks and limitations honestly.
9. Maintain context checkpoints tied to real Git HEADs.
10. Do not confuse implementation completion with verification or release readiness.

> The unit of progress is not a file, a class, a commit count or a percentage. It is a meaningful deliverable with explicit evidence of correctness.
