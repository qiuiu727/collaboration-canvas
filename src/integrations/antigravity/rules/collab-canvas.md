---
trigger: manual
description: 通过 @collab-canvas 选择协作画布规则，使用 /collab-canvas 显式调用技能。
---

使用 `collab-canvas` 技能执行用户明确要求的登记或任务处理。登记用 `canvas_register`。处理指定的 `deliveryId` 时先调用 `canvas_claim`，完成后调用 `canvas_complete`。
