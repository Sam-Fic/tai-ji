import type { VariantProps } from 'class-variance-authority'
import { cva } from 'class-variance-authority'

// variants 定义独立成文件（R2 S-1）：Button.vue 与本目录 barrel 都从此处导入，
// 避免 Button.vue ↔ index.ts 目录 barrel 自引用环（barrel 再导出 Button.vue，
// Button.vue 又 from '.' 取 variants 会封住环）。原导出位置经 index.ts
// `export *` 保持不变，外部消费方 import 路径零变化。
export const buttonVariants = cva(
  // 焦点双环阴影 = DESIGN.md §.btn 明文刻意值（内环 2px accent、外环 4px black/0.4
  // 亮色底可见性衬底），非默认 ring 系——字面色保留。
  // 图标默认尺寸 = :where() 整体零特异性（生成 `:where(.cls svg)`，特异性 0,0,0）：
  // 使用方在 svg 上写的任何普通尺寸类（size-[17px] 等，0,1,0）结构性恒赢，禁止再退回
  // [&_svg]:size-4 式后代选择器（0,1,1）——它会压制单点尺寸类，逼使用方散布 ! important。
  // size-4 字面保留 rem 缩放语义（未显式指定尺寸的图标仍随根字号 1rem）。
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-[background-color,color,border-color,transform] duration-[var(--duration-fast)] ease-[var(--ease)] active:scale-[0.97] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--accent),0_0_0_4px_rgba(0,0,0,0.4)] disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [:where(&_svg)]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-accent text-accent-fg hover:bg-accent-hover',
        secondary:
          'bg-transparent border border-border text-neutral-fg hover:bg-surface-hover',
        ghost: 'hover:bg-surface-hover',
        quiet:
          // 移动原语 quiet（remote-use-mobile-v2 §6.9 / spec §6.1）：透明底 + mid 字——
          // 静默图标钮档（ghost 的 hover 才有软底，quiet 常态即降权文字色）
          'text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg',
        danger: 'text-danger hover:bg-danger-soft',
        // 危险实底钮（demo pages.css .btn.danger-solid：--danger 底 + --danger-fg 字 + hover
        // brightness 1.1）；消费方 = ConfirmDialog 危险确认分支等需要重钮权重的危险动作
        'danger-solid':
          'bg-danger text-[color:var(--danger-fg)] hover:brightness-110',
        destructive:
          // 移动原语 destructive（spec §6.1）：--danger-soft 底 + --danger-text 字——
          // 删除/停止/断开等破坏动作的中权重档（danger-solid 之上、ghost danger 之下；
          // spec 配「必须配确认」纪律归消费方）
          'bg-danger-soft text-[color:var(--danger-text)] hover:brightness-110',
      },
      size: {
        default: 'h-9 px-4 py-2',
        dense: 'h-8 px-3',
        sm: 'h-9 rounded-md px-3',
        icon: 'h-10 w-10',
        // 移动触控档（spec §6.1「icon 44×44」）：--m-tap 热区，桌面存量尺寸档零变化
        'icon-44': 'h-[var(--m-tap)] w-[var(--m-tap)]',
        // 低强调小档（mobile v3 spec §10.2 设置入口 36px）：非主触控目标（页头低频入口）
        'icon-36': 'size-9',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

export type ButtonVariants = VariantProps<typeof buttonVariants>
