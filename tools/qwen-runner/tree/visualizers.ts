import type { TreeNode } from './topology.js'
import { growTree } from './growth.js'
import { growCrown } from './crown.js'

export type Point3 = [number, number, number]
export type Spline = [Point3, Point3, Point3, Point3]
export type Geometry = { stem: Spline; twig?: Spline; leaf: Point3; petioles: Spline[] }
export type Visualizer = {
  id: string
  label: string
  hint: string
  legend: string
  grow: (nodes: ReadonlyMap<string, TreeNode>) => ReadonlyMap<string, Geometry>
}
export const visualizers = [
  {
    id: 'lines',
    label: 'Линии',
    hint: 'Вопросы на линии, заметки и тезисы на листьях',
    legend: 'Кружок — вопрос · Линия — ветка',
    grow: growTree,
  },
  {
    id: 'crown',
    label: 'Крона',
    hint: 'Первоначальный вид с вопросами на побегах и развилках',
    legend: 'Кружок — вопрос · Развилка — новая ветка',
    grow: growCrown,
  },
] as const satisfies readonly Visualizer[]
export type TreeLayout = (typeof visualizers)[number]['id']
