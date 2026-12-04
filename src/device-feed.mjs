// 合成部件目录与补充设备来件。
// Q1 是客户 C 原押金合同 [P7, Q1] 的承诺原件；Q2 是从 P8 拆出的同外观替件，
// 二者外观同组，只有实际贴签扫描能证明当前槽内是哪一件。
import devicePackets from '../inputs-device.json' with { type: 'json' };

export const PART_CATALOG = [
  {
    id: 'Q1',
    label: 'Q1',
    appearanceGroup: 'cap-cover',
    lookAlikeWith: ['Q2'],
    role: 'original-cap-of-contract-C-original',
    note: 'C 原租约 P7 罩件原件，合同 p1 scope=[P7,Q1]，退架时留在工地 yard-c，t=26 才实际交回',
  },
  {
    id: 'Q2',
    label: 'Q2',
    appearanceGroup: 'cap-cover',
    lookAlikeWith: ['Q1'],
    originFrame: 'P8',
    role: 'look-alike-replacement-cap',
    note: '维修站从 P8 拆下的好件（w1 taken→bench），后补装到 P7 cap（w2/b2/@18），是唯一替件；贴签扫描才与 Q1 区分',
  },
];

// 压脚检测基础信号（t=18 补装、t=19 实证、分支二 t=27 释放、t=30 复装压紧）。
export const PRESS_PACKETS = devicePackets.pressFoot;
// 旧工站断线补传 / 同槽绕回迟报（用于防护核验）。
export const LATE_REPORTS = devicePackets.lateReports;

export default devicePackets;
