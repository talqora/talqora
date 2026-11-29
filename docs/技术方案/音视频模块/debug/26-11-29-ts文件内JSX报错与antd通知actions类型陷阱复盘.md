# 26-11-29 .ts 文件内 JSX 报错与 antd 通知 actions 类型陷阱 — 复盘

> 结论先行:①`.ts` 文件(非 `.tsx`)里写 JSX 会得到一屏 `TS1005 '>' expected` 语法错误,与业务无关、极具迷惑性,应改用 `createElement`;②antd 5.26 的 notification 已把 `btn` 标 deprecated,但替代品 `actions` 在该版本的**类型是 `ReactNode` 而非对象数组**——照新版文档写 `actions:[{key,label,onClick}]` 会报「类型不匹配」,正确写法是 `actions: createElement(Button, ...)`。③顺带:OpenAPI 生成类型里 `Message.seq` 是 `number | null | undefined` 可选,幂等工具函数签名必须放宽,否则 tsc 报错一串。

---

## 1. 坑一:.ts 文件写 JSX 的语法错误雪崩

### 现象

在 `useCall.ts`(后缀 `.ts`)里给 notification 加回拨按钮,写了 JSX:

```tsx
btn: (
  <Button size="small" type="primary" onClick={...}>回拨</Button>
),
```

`npx tsc -b` 报出 **18 个错误**,全部形如:

```
src/hooks/useCall.ts(823,13): error TS1005: '>' expected.
src/hooks/useCall.ts(831,12): error TS1161: Unterminated regular expression literal.
```

错误位置从 JSX 处向文件尾蔓延——**JSX 只能出现在 .tsx 文件**,`.ts` 里 `<Button>` 被当小于号/泛型解析,后续代码全部连带报错。

### 根因与修复

JSX 是 TypeScript 编译器按**文件扩展名**启用的语法,与 tsconfig 的 jsx 配置无关。`useCall.ts` 是纯逻辑 hook(内含大量模块级状态),不值得为一段 UI 改扩展名。改用 `createElement`:

```ts
import { createElement } from 'react';
import { Button } from 'antd';

actions: createElement(
  Button,
  { size: 'small', type: 'primary', onClick: () => { ... } },
  '回拨',
),
```

### 教训

- 看到 `TS1005 '>' expected` 在非头部位置批量爆发,先查是否 `.ts` 文件里写了 JSX;
- 逻辑 hook 里偶发 UI 片段,用 `createElement` 而非改 `.tsx`(改扩展名会牵连导入路径与仓库约定)。

## 2. 坑二:antd 5.26 的 notification `btn` deprecated 且 `actions` 类型是 ReactNode

### 现象

首次实现用 `btn` 属性,e2e console 报:

```
Warning: [antd: Notification] `btn` is deprecated. Please use `actions` instead.
```

按 antd 新版文档把 `btn` 改成对象数组后,tsc 报错:

```
Type '{ key: string; label: string; onClick: () => void; }[]' is not assignable to type 'ReactNode'.
```

### 根因

查 `node_modules/antd/es/notification/interface.d.ts`:

```ts
/** @deprecated Please use `actions` instead */
btn?: React.ReactNode;
actions?: React.ReactNode;   // ← 本版本(5.26)仍是 ReactNode
```

即:**deprecated 提示提前于类型演进**——5.26 里 `actions` 只是 `btn` 的新名字(仍是 `ReactNode`),「`actions: {key,label,onClick}[]`」是更新版本才有的类型。对象数组写法在本版本必然类型报错。

### 修复(最终形态,`web/src/hooks/useCall.ts:821-833`)

```ts
notification.info({
  message: '未接来电',
  description: `${name} 的${typeText}通话`,
  actions: createElement(
    Button,
    { size: 'small', type: 'primary', onClick: () => { notification.destroy(); ... } },
    '回拨',
  ),
  duration: 6,
});
```

消除 deprecated 警告,且类型在本版本成立。

### 教训

- 处理 deprecation 前**先看本仓库锁定的版本类型**,别照抄最新文档;
- `node_modules/antd/es/notification/interface.d.ts` 是唯一权威,与文档冲突时以它为準。

## 3. 坑三:OpenAPI 生成的 `Message.seq` 可选,幂等函数签名必须放宽

### 现象

`useAppResync`/`useGlobalMessageListener` 调用 `isDuplicateMessage(msg.conversationId, msg.seq)` 时 tsc 报一串:

```
Argument of type 'number | null | undefined' is not assignable to parameter of type 'number'.
```

### 根因

契约里 seq 是可选的(`web/src/contracts/openapi/schema.d.ts`:`seq?: number | null`),而工具函数签名写死了 `seq: number`。

### 修复

`web/src/utils/messageDedup.ts:7-14` 签名放宽,内部归一:

```ts
export function isDuplicateMessage(conversationId: string, seq: number | null | undefined): boolean {
  const s = seq ?? 0;
  ...
}
export function noteMessage(conversationId: string, seq: number | null | undefined): void {
  const s = seq ?? 0;
  ...
}
```

### 教训

- 消费**生成契约类型**的工具函数,签名一律按契约的可选性来(seq 可选、字段可空),不要按业务直觉写死;
- 幂等/位点类函数对「缺失值」要显式定义语义(此处:缺失按 0 处理 = 不参与去重),而不是让 tsc 替你发现。
