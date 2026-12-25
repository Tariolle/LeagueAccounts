// The League client's starting screen, in place of the one that Rose's library draws there: a
// helmet drawn in molten metal, which then turns to gold. The plugin gets this file's text, and
// only when League Accounts brought that library: no imports here.
//
// The client is busy while this shows. So everything that moves is a layer of its own that only
// turns, slides or fades, which the browser goes on doing at the screen's rate meanwhile.

/** The screen's own block. The client removes it once it has started. */
const SCREEN = 'div[id^="index_loading_div"]';

const HALF = "M128 11 L156 36 Q138 56 137 88 Q143 56 163 44 Q206 62 206 104 L206 129 Q187 148 184 192 Q190 160 205 142 L205 164 L212 188 L178 216 L150 244 L153 191 L158 152 Q188 140 198 105 L148 131 Q144 136 140 172 L128 187 Z";
const LINE = "M128 11 L156 36 Q138 56 137 88 Q143 56 163 44 Q206 62 206 104 L206 129 Q187 148 184 192 Q190 160 205 142 L205 164 L212 188 L178 216 L150 244 L153 191 L158 152 Q188 140 198 105 L148 131 Q144 136 140 172 L128 187 L116 172 Q112 136 108 131 L58 105 Q68 140 98 152 L103 191 L106 244 L78 216 L44 188 L51 164 L51 142 Q66 160 72 192 Q69 148 50 129 L50 104 Q50 62 93 44 Q113 56 119 88 Q118 56 100 36 L128 11 Z";
// "LEAGUE ACCOUNTS" in Cinzel Black (SIL Open Font License 1.1), as shapes.
const WORD = "M171 565.4V627H153V565.4ZM193.9 622.5 197.4 627H170.7V622.5ZM201 606.6 197.7 627H178.7L181.8 622.5Q186.1 622.5 189.7 620.6Q193.4 618.7 196.1 615.2Q198.8 611.6 200.1 606.6ZM153.2 620.6V627H146.2V626.1Q146.2 626.1 146.8 626.1Q147.3 626.1 147.3 626.1Q149.6 626.1 151.3 624.5Q152.9 622.9 153 620.6ZM153.2 571.8H153Q152.9 569.5 151.3 567.9Q149.6 566.3 147.3 566.3Q147.3 566.3 146.8 566.3Q146.2 566.3 146.2 566.3V565.4H153.2ZM170.7 571.8V565.4H177.8V566.3Q177.7 566.3 177.2 566.3Q176.6 566.3 176.6 566.3Q174.4 566.3 172.7 567.9Q171.1 569.5 171 571.8ZM230.4 565.4V627H212.3V565.4ZM253.3 622.5 256.8 627H230.1V622.5ZM250.4 594.4V598.8H230.1V594.4ZM255 565.4V569.9H230.1V565.4ZM260.4 606.6 257 627H238L241.2 622.5Q245.4 622.5 249.1 620.6Q252.7 618.7 255.5 615.2Q258.2 611.6 259.5 606.6ZM250.4 598.7V608.9H249.5V608.4Q249.5 604.3 246.8 601.6Q244.1 598.9 240 598.8V598.7ZM250.4 584.4V594.6H240V594.4Q244.1 594.4 246.8 591.6Q249.6 588.9 249.5 584.8V584.4ZM255 569.6V581.9H254.1V581.2Q254.1 576 251.2 572.9Q248.2 569.9 242.8 569.8V569.6ZM255 563.8V566.4L244.3 565.4Q246.2 565.4 248.4 565.1Q250.5 564.9 252.4 564.5Q254.2 564.2 255 563.8ZM212.6 620.6V627H205.6V626.1Q205.6 626.1 206.1 626.1Q206.7 626.1 206.7 626.1Q209 626.1 210.6 624.5Q212.3 622.9 212.3 620.6ZM212.6 571.8H212.3Q212.3 569.5 210.6 567.9Q209 566.3 206.7 566.3Q206.7 566.3 206.1 566.3Q205.6 566.3 205.6 566.3V565.4H212.6ZM294.5 563.3 325 626.5H303.8L286.9 585.8ZM275.6 620.6Q274.8 622.3 275.2 623.6Q275.7 624.8 276.8 625.5Q277.9 626.1 278.9 626.1H279.7V627H260.1V626.1Q260.1 626.1 260.5 626.1Q260.9 626.1 260.9 626.1Q262.9 626.1 265.1 624.8Q267.2 623.6 268.6 620.6ZM294.5 563.3V577L272.9 626.7H265.7L288.7 576.4Q289.1 575.6 289.9 573.9Q290.6 572.2 291.5 570.2Q292.3 568.1 293 566.3Q293.6 564.4 293.7 563.3ZM301.7 608V612.4H276.8V608ZM301.3 620.6H322.1Q323.6 623.6 325.7 624.8Q327.8 626.1 329.8 626.1Q329.8 626.1 330.2 626.1Q330.5 626.1 330.5 626.1V627H297.2V626.1H297.9Q299.7 626.1 301.1 624.7Q302.4 623.2 301.3 620.6ZM398 602.4V616.9Q395.9 619.5 391.2 622.2Q386.5 624.8 380.2 626.5Q373.8 628.2 366.4 628.2Q356 628.2 348.3 624.4Q340.6 620.6 336.3 613.4Q332.1 606.1 332.1 596Q332.1 586.1 336.2 579Q340.4 571.8 348.3 568Q356.3 564.2 367.3 564.2Q372.1 564.2 377.2 564.7Q382.2 565.3 386.6 566.2Q390.9 567.1 393.5 568.2L392.6 585H391.8Q390 578.4 386.7 574.9Q383.5 571.3 379.5 569.9Q375.6 568.6 371.7 568.6Q364.6 568.6 360.1 571.9Q355.6 575.3 353.5 581.5Q351.4 587.8 351.4 596.9Q351.4 605.2 353.2 611.2Q355 617.3 358.8 620.6Q362.5 623.8 368.3 623.8Q371.2 623.8 373.9 622.8Q376.5 621.7 378.2 619.6Q379.9 617.5 379.9 614.4L380 602.4Q380 598.4 375.5 598.4H374.1V597.5H403.7V598.4H402.4Q397.8 598.4 398 602.4ZM433.5 565.4V604.1Q433.5 610.3 435.4 614.7Q437.4 619.1 440.9 621.4Q444.5 623.7 449.5 623.7Q454.6 623.7 458.2 621.5Q461.8 619.3 463.7 615.2Q465.6 611.1 465.6 605.3V565.4H473.3V604.4Q473.3 611.8 470.2 617.1Q467.1 622.5 461.2 625.4Q455.3 628.2 446.9 628.2Q436.1 628.2 429.1 625.4Q422.2 622.5 418.8 617.2Q415.5 611.9 415.5 604.5V565.4ZM415.7 565.4V570.7H415.5Q415.5 568.7 414.1 567.5Q412.7 566.3 410.8 566.3Q410.8 566.3 410.1 566.3Q409.4 566.3 409.4 566.3V565.4ZM439.6 565.4V566.3Q439.6 566.3 438.9 566.3Q438.2 566.3 438.2 566.3Q436.2 566.3 434.9 567.5Q433.5 568.7 433.5 570.7H433.3V565.4ZM465.9 565.4V570.7H465.6Q465.6 568.7 464.3 567.5Q462.9 566.3 461 566.3Q461 566.3 460.3 566.3Q459.6 566.3 459.6 566.3V565.4ZM479.4 565.4V566.3Q479.4 566.3 478.6 566.3Q477.9 566.3 477.9 566.3Q476 566.3 474.6 567.5Q473.3 568.7 473.3 570.7H473.1V565.4ZM510.6 565.4V627H492.5V565.4ZM533.4 622.5 537 627H510.3V622.5ZM530.5 594.4V598.8H510.3V594.4ZM535.2 565.4V569.9H510.3V565.4ZM540.6 606.6 537.2 627H518.2L521.4 622.5Q525.6 622.5 529.3 620.6Q532.9 618.7 535.6 615.2Q538.4 611.6 539.7 606.6ZM530.5 598.7V608.9H529.7V608.4Q529.7 604.3 527 601.6Q524.3 598.9 520.2 598.8V598.7ZM530.5 584.4V594.6H520.2V594.4Q524.3 594.4 527 591.6Q529.8 588.9 529.7 584.8V584.4ZM535.2 569.6V581.9H534.3V581.2Q534.3 576 531.3 572.9Q528.3 569.9 523 569.8V569.6ZM535.2 563.8V566.4L524.5 565.4Q526.4 565.4 528.6 565.1Q530.7 564.9 532.6 564.5Q534.4 564.2 535.2 563.8ZM492.8 620.6V627H485.8V626.1Q485.8 626.1 486.3 626.1Q486.9 626.1 486.9 626.1Q489.2 626.1 490.8 624.5Q492.4 622.9 492.5 620.6ZM492.8 571.8H492.5Q492.4 569.5 490.8 567.9Q489.2 566.3 486.9 566.3Q486.9 566.3 486.3 566.3Q485.8 566.3 485.8 566.3V565.4H492.8ZM598.7 563.3 629.1 626.5H608L591 585.8ZM579.8 620.6Q579 622.3 579.4 623.6Q579.9 624.8 581 625.5Q582.1 626.1 583.1 626.1H583.9V627H564.3V626.1Q564.3 626.1 564.7 626.1Q565.1 626.1 565.1 626.1Q567.1 626.1 569.3 624.8Q571.4 623.6 572.8 620.6ZM598.7 563.3V577L577 626.7H569.9L592.9 576.4Q593.3 575.6 594.1 573.9Q594.8 572.2 595.7 570.2Q596.5 568.1 597.2 566.3Q597.8 564.4 597.9 563.3ZM605.9 608V612.4H581V608ZM605.5 620.6H626.2Q627.7 623.6 629.8 624.8Q632 626.1 634 626.1Q634 626.1 634.3 626.1Q634.7 626.1 634.7 626.1V627H601.3V626.1H602.1Q603.9 626.1 605.3 624.7Q606.6 623.2 605.5 620.6ZM697.3 601.3 699.4 617.3Q697.7 620.2 694.5 622.7Q691.4 625.2 686.5 626.7Q681.7 628.2 674.7 628.2Q662.9 628.1 654.2 624.4Q645.6 620.7 640.9 613.5Q636.2 606.4 636.2 596.1Q636.2 586.1 640.8 578.9Q645.4 571.7 654 568Q662.6 564.2 674.8 564.2Q682.2 564.2 687.9 565.4Q693.7 566.6 697.4 568.2L696.5 585H695.7Q693.1 575.7 688.1 572.1Q683.1 568.6 676.3 568.6Q669.8 568.6 665.2 571.8Q660.5 575.1 658.1 581.2Q655.6 587.2 655.6 595.8Q655.6 604.5 657.9 610.7Q660.2 616.9 664.5 620.3Q668.7 623.7 674.7 623.8Q681.8 623.8 686.1 621.7Q690.3 619.6 692.7 614.6Q695 609.7 696.6 601.3ZM769.1 601.3 771.2 617.3Q769.5 620.2 766.3 622.7Q763.2 625.2 758.3 626.7Q753.4 628.2 746.5 628.2Q734.7 628.1 726 624.4Q717.4 620.7 712.7 613.5Q708 606.4 708 596.1Q708 586.1 712.6 578.9Q717.2 571.7 725.8 568Q734.4 564.2 746.6 564.2Q754 564.2 759.7 565.4Q765.5 566.6 769.2 568.2L768.3 585H767.5Q764.9 575.7 759.9 572.1Q754.8 568.6 748.1 568.6Q741.6 568.6 736.9 571.8Q732.3 575.1 729.9 581.2Q727.4 587.2 727.4 595.8Q727.4 604.5 729.7 610.7Q732 616.9 736.2 620.3Q740.5 623.7 746.5 623.8Q753.6 623.8 757.8 621.7Q762.1 619.6 764.4 614.6Q766.8 609.7 768.4 601.3ZM816.3 564.2Q827.7 564.2 835.9 568Q844.1 571.8 848.5 579Q852.9 586.1 852.9 596.2Q852.9 606.2 848.5 613.4Q844.1 620.6 835.9 624.4Q827.7 628.2 816.3 628.2Q805 628.2 796.8 624.4Q788.6 620.6 784.2 613.4Q779.8 606.3 779.8 596.2Q779.8 586.2 784.2 579Q788.6 571.8 796.8 568Q805 564.2 816.3 564.2ZM816.3 623.8Q821.8 623.8 825.6 620.5Q829.4 617.2 831.5 611.1Q833.5 604.9 833.5 596.2Q833.5 587.5 831.5 581.3Q829.4 575.2 825.6 571.9Q821.8 568.6 816.3 568.6Q811 568.6 807.1 571.9Q803.3 575.2 801.3 581.3Q799.3 587.5 799.3 596.2Q799.3 604.9 801.3 611.1Q803.3 617.2 807.1 620.5Q811 623.8 816.3 623.8ZM885.1 565.4V604.1Q885.1 610.3 887.1 614.7Q889 619.1 892.6 621.4Q896.1 623.7 901.1 623.7Q906.2 623.7 909.8 621.5Q913.4 619.3 915.3 615.2Q917.2 611.1 917.2 605.3V565.4H924.9V604.4Q924.9 611.8 921.8 617.1Q918.7 622.5 912.8 625.4Q907 628.2 898.5 628.2Q887.8 628.2 880.8 625.4Q873.8 622.5 870.4 617.2Q867.1 611.9 867.1 604.5V565.4ZM867.4 565.4V570.7H867.1Q867.1 568.7 865.7 567.5Q864.4 566.3 862.4 566.3Q862.4 566.3 861.7 566.3Q861 566.3 861 566.3V565.4ZM891.2 565.4V566.3Q891.2 566.3 890.5 566.3Q889.8 566.3 889.8 566.3Q887.9 566.3 886.5 567.5Q885.1 568.7 885.1 570.7H885V565.4ZM917.5 565.4V570.7H917.2Q917.2 568.7 915.9 567.5Q914.5 566.3 912.6 566.3Q912.6 566.3 911.9 566.3Q911.2 566.3 911.2 566.3V565.4ZM931 565.4V566.3Q931 566.3 930.3 566.3Q929.6 566.3 929.6 566.3Q927.6 566.3 926.3 567.5Q924.9 568.7 924.9 570.7H924.7V565.4ZM943.3 564.1 1002.7 616.9 1003.8 628.2 944.4 575.5ZM943.8 620.8V627H936.5V626.1Q936.5 626.1 937.3 626.1Q938.1 626.1 938.2 626.1Q940.4 626.1 942 624.5Q943.5 623 943.5 620.8ZM961.7 620.8Q961.7 623 963.2 624.5Q964.8 626.1 967 626.1Q967.1 626.1 967.9 626.1Q968.7 626.1 968.7 626.1V627H961.4V620.8ZM943.3 564.1 961.6 583.1 961.7 627H943.5V575.1Q943.5 569.9 943 567Q942.4 564.1 942.4 564.1ZM1003.5 565.4V617Q1003.5 620.6 1003.8 623.1Q1004.1 625.7 1004.3 627Q1004.6 628.2 1004.6 628.2H1003.8L985.4 607.8V565.4ZM1010.5 565.4V566.3Q1010.5 566.3 1009.7 566.3Q1008.9 566.3 1008.9 566.3Q1006.7 566.3 1005.1 567.8Q1003.6 569.4 1003.5 571.6H1003.2V565.4ZM978.3 565.4H985.6V571.6H985.4Q985.3 569.4 983.8 567.8Q982.3 566.3 980 566.3Q980 566.3 979.2 566.3Q978.4 566.3 978.3 566.3ZM1054 565.7V627H1036V565.7ZM1074.9 565.3V569.7H1015.1V565.3ZM1074.9 569.4V581.9L1074 581.8V581.2Q1074 575.9 1071 572.8Q1068 569.8 1062.7 569.7V569.4ZM1074.9 563.7V566.3L1064.2 565.3Q1066.1 565.3 1068.3 565Q1070.4 564.8 1072.3 564.4Q1074.1 564.1 1074.9 563.7ZM1036.3 620.6V627H1029.2V626.1Q1029.2 626.1 1029.8 626.1Q1030.4 626.1 1030.4 626.1Q1032.7 626.1 1034.3 624.5Q1035.9 622.9 1036 620.6ZM1053.8 620.6H1054Q1054.1 622.9 1055.8 624.5Q1057.4 626.1 1059.7 626.1Q1059.7 626.1 1060.2 626.1Q1060.8 626.1 1060.8 626.1V627H1053.8ZM1027.4 569.4V569.7Q1022 569.8 1019 572.8Q1016 575.9 1016 581.2V581.8L1015.1 581.9V569.4ZM1015.1 563.7Q1016 564.1 1017.8 564.4Q1019.6 564.8 1021.8 565Q1024 565.3 1025.9 565.3L1015.1 566.3ZM1103.6 564.2Q1105.5 564.2 1108.8 564.3Q1112 564.5 1115.5 564.8Q1119 565.1 1121.7 565.4Q1124.3 565.8 1125.1 566.1L1123.4 579.4H1122.5Q1122.5 574.6 1118.7 571.6Q1115 568.6 1108.5 568.6Q1103.1 568.6 1100 570.6Q1096.8 572.7 1096.5 576Q1096.3 579.1 1098.7 580.9Q1101.1 582.6 1104.4 584.1L1120.8 591.8Q1125.7 594 1128.6 598.2Q1131.4 602.4 1130.9 608.9Q1130.3 618.3 1123.1 623.3Q1115.8 628.2 1103.3 628.2Q1098.2 628.2 1094.1 627.4Q1089.9 626.6 1087 625.4Q1084 624.1 1082.4 622.5Q1081.5 620.3 1081.6 617.1Q1081.8 614 1082.8 610.9Q1083.8 607.7 1085.3 605.9H1086Q1085.8 610.5 1088 614.6Q1090.2 618.7 1094.6 621.3Q1099 623.8 1105.1 623.8Q1111.5 623.8 1114.5 621.2Q1117.6 618.6 1117.6 615.2Q1117.6 612.4 1115.4 610.1Q1113.2 607.8 1108.2 605.5L1093.9 598.8Q1087.8 596 1085 591.1Q1082.3 586.2 1083.1 579.9Q1083.7 574.8 1086.3 571.3Q1089 567.8 1093.3 566Q1097.7 564.2 1103.6 564.2ZM1125.3 565 1125 566.9H1112.3V565Z";
const GRAIN = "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";

// Where the helmet stands on a stage of 1280 by 720.
const PLACE = 'transform="translate(377.6 20) scale(2.05)"';
const MIRROR = 'transform="translate(256 0) scale(-1 1)"';

export const INTRO = `
html body ${SCREEN}::before, html body ${SCREEN}::after { display: none; }
.la-intro { position: fixed; inset: 0; overflow: hidden; container-type: size; background: #0d0403; }
.la-stage { position: absolute; left: 50%; top: 50%; width: max(100cqw, 177.78cqh); height: max(100cqh, 56.25cqw); transform: translate(-50%, -50%); container-type: size; }
.la-stage svg { position: absolute; left: 0; top: 0; width: 100cqw; height: 100cqh; }
.la-grain { position: absolute; inset: 0; background: url("data:image/png;base64,${GRAIN}"); }
.la-stage .la-heat { animation: la-heat 1.6s ease-out both, la-breath 2.6s 1.6s ease-in-out infinite alternate; }
.la-side { position: absolute; top: 0; width: 50%; height: 100%; overflow: hidden; }
.la-half { position: absolute; top: 40cqh; width: 75cqw; height: 150cqw; margin-top: -75cqw; overflow: hidden; }
.la-back { position: absolute; top: 75cqw; width: 0; height: 0; }
.la-back svg { top: -40cqh; }
.la-right { left: 50%; }
.la-right .la-half { left: 0; transform-origin: 0 50%; }
.la-right .la-back { left: 0; }
.la-right svg { left: -50cqw; }
.la-left { left: 0; }
.la-left .la-half { right: 0; transform-origin: 100% 50%; }
.la-left .la-back { right: 0; }
.la-left svg { left: -50cqw; }
.la-right .la-half, .la-left .la-back { animation: la-to-right 0.78s cubic-bezier(0.45, 0, 0.3, 1) both; }
.la-left .la-half, .la-right .la-back { animation: la-to-left 0.78s cubic-bezier(0.45, 0, 0.3, 1) both; }
.la-stage .la-ridge { transform-origin: 50% 5.9%; animation: la-ridge 0.5s cubic-bezier(0.45, 0, 0.3, 1) both; }
.la-stage .la-gold { animation: la-show 0.09s 0.76s linear both; }
.la-stage .la-hot { opacity: 0; animation: la-cool 1.3s 0.76s ease-out; }
.la-stage .la-word { transform-origin: 50% 84%; animation: la-word 0.4s 0.84s cubic-bezier(0.1, 0.9, 0.2, 1) both; }
.la-spark, .la-ember { position: absolute; opacity: 0; background: var(--c); }
.la-spark { animation: la-spark 0.95s 0.76s cubic-bezier(0.1, 0.7, 0.3, 1); }
.la-ember { border-radius: 50%; animation: la-ember 3.2s linear infinite; }
@keyframes la-to-right { from { transform: rotate(-180deg); } to { transform: rotate(0deg); } }
@keyframes la-to-left { from { transform: rotate(180deg); } to { transform: rotate(0deg); } }
@keyframes la-ridge { from { transform: scaleY(0); } to { transform: scaleY(1); } }
@keyframes la-show { from { opacity: 0; } to { opacity: 1; } }
@keyframes la-cool { from { opacity: 1; } to { opacity: 0; } }
@keyframes la-heat { 0% { opacity: 0.2; transform: scale(0.8); } 48% { opacity: 0.4; transform: scale(0.85); } 58% { opacity: 1; transform: scale(1.15); } 100% { opacity: 0.6; transform: scale(1); } }
@keyframes la-breath { from { opacity: 0.6; } to { opacity: 0.85; } }
@keyframes la-word { from { opacity: 0; transform: scale(1.25); } to { opacity: 1; transform: scale(1); } }
@keyframes la-spark { from { opacity: 1; transform: rotate(var(--a)) translateX(10cqw); } to { opacity: 0; transform: rotate(var(--a)) translateX(var(--d)); } }
@keyframes la-ember { 0% { opacity: 0; transform: none; } 15% { opacity: 0.9; } 100% { opacity: 0; transform: translate(var(--x), -34cqw); } }
@media (prefers-reduced-motion: reduce) { .la-intro * { animation: none !important; } }
`;

const picture = (name, content) => `<svg class="${name}" viewBox="0 0 1280 720">${content}</svg>`;
const helmet = (left, right) => `<path d="${HALF}" fill="${left}" ${MIRROR}/><path d="${HALF}" fill="${right}"/>`;
const slope = (id, ...stops) => `<linearGradient id="${id}" x2="0" y2="1">${stops.map(([at, color]) => `<stop offset="${at}" stop-color="${color}"/>`).join("")}</linearGradient>`;
const glow = (id, ...stops) => `<radialGradient id="${id}">${stops.map(([at, color, opacity]) => `<stop offset="${at}" stop-color="${color}" stop-opacity="${opacity}"/>`).join("")}</radialGradient>`;
// The planes that catch the light: crest, brow and cheek.
const PLANES = [
  ["M128 11 L156 36 Q138 56 137 88 L128 120 Z", 0.38], ["M163 44 Q206 62 206 104 L206 112 Q196 72 163 44 Z", 0.52],
  ["M198 105 L148 131 L142 152 L139 128 Z", 0.34], ["M158 152 L166 150 L163 190 L150 244 L153 191 Z", 0.45],
].map(([shape, opacity]) => `<path d="${shape}" fill="#fff0bd" opacity="${opacity}"/>`).join("");
const OUTLINE = picture("", `<path d="${LINE}" ${PLACE} fill="none" stroke="#ffcf6b" stroke-width="2.2" stroke-linejoin="round"/>`);

/** Always the same numbers between 0 and 1, so that the screen looks as it was drawn. */
function dice(seed) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

function sparks(random) {
  return Array.from({ length: 34 }, () => {
    const angle = random() * 360;
    const color = ["#fff2c4", "#ffb23e", "#ff7a1a"][Math.floor(random() * 3)];
    return `<i class="la-spark" style="left: 50%; top: 38%; width: ${(0.6 + random() * 2).toFixed(2)}cqw; height: ${(0.12 + random() * 0.15).toFixed(2)}cqw; transform-origin: 0 50%; --c: ${color}; --a: ${angle.toFixed(0)}deg; --d: ${(26 + random() * 26).toFixed(0)}cqw"></i>`;
  }).join("");
}

function embers(random) {
  return Array.from({ length: 32 }, () => {
    const size = 0.18 + random() * 0.34;
    const color = ["#ffb23e", "#ff7a1a", "#ff5210"][Math.floor(random() * 3)];
    return `<i class="la-ember" style="left: ${(8 + random() * 84).toFixed(1)}%; top: ${(72 + random() * 30).toFixed(1)}%; width: ${size.toFixed(2)}cqw; height: ${size.toFixed(2)}cqw; --c: ${color}; --x: ${(random() * 11 - 5.5).toFixed(1)}cqw; animation-delay: -${(random() * 3.2).toFixed(2)}s"></i>`;
  }).join("");
}

function draw(screen) {
  const random = dice(7);
  const half = (side) => `<div class="la-side la-${side}"><div class="la-half"><div class="la-back">${OUTLINE}</div></div></div>`;
  const intro = document.createElement("div");
  intro.className = "la-intro";
  intro.innerHTML = `<div class="la-stage">
${picture("", `<defs>${slope("la-bed", [0, "#0d0403"], [1, "#a03a09"])}</defs><rect x="-10" y="470" width="1300" height="260" fill="url(#la-bed)"/>`)}
${picture("la-heat", `<defs>${glow("la-fire", [0, "#ff7a1a", 0.8], [0.45, "#a22d06", 0.45], [1, "#2a0a02", 0])}</defs><ellipse cx="640" cy="275" rx="520" ry="360" fill="url(#la-fire)"/>`)}
<div class="la-grain"></div>
${embers(random)}
${picture("la-gold", `<defs>${slope("la-light", [0, "#ffe9a8"], [0.4, "#e0a83e"], [1, "#8a4a12"])}${slope("la-shade", [0, "#d59a35"], [0.5, "#9c6419"], [1, "#4b2208"])}</defs><g ${PLACE}>${helmet("url(#la-light)", "url(#la-shade)")}${PLANES}<g ${MIRROR}>${PLANES}</g></g>`)}
${half("left")}${half("right")}
${picture("la-ridge", `<path d="M128 11 V187" ${PLACE} stroke="#ffcf6b" stroke-width="2.2"/>`)}
${picture("la-hot", `<g ${PLACE}>${helmet("#fff6d8", "#fff6d8")}</g>`)}
${sparks(random)}
${picture("la-word", `<path d="${WORD}" fill="#ffe3a1"/>`)}
</div>`;
  screen.append(intro);
}

/** Shows the screen, now or as soon as the client's own is there. */
export function intro() {
  const style = document.createElement("style");
  style.textContent = INTRO;
  document.documentElement.append(style);
  const find = () => {
    const screen = document.querySelector(SCREEN);
    if (screen) draw(screen);
    return Boolean(screen);
  };
  if (find()) return;
  const watch = new MutationObserver(() => { if (find()) watch.disconnect(); });
  watch.observe(document.documentElement, { childList: true, subtree: true });
  // Without that screen, as when the client's page is only loaded again, there is nothing to wait for.
  addEventListener("load", () => setTimeout(() => watch.disconnect(), 10000));
}
