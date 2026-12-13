#!/usr/bin/env python3
"""Bake the glyph atlas for apps/cluster_lyrics (lyric_font_data.js).

The kit's own atlases only carry ASCII. Song text needs umlauts, accents and
Cyrillic, so this app ships its own alpha atlas baked from Noto Sans CJK SC
(free licence, see apps/cluster_lyrics/DEJAVU_LICENSE.txt).

Usage: python3 tools/bake_lyric_font.py [font-dir]
Needs Pillow >= 9.2. The output is deterministic for a given font file.
"""
import base64
import json
import os
import sys
import zlib

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'apps', 'cluster_lyrics', 'lyric_font_data.js')
FONT_DIR = sys.argv[1] if len(sys.argv) > 1 else '/usr/share/fonts/truetype/dejavu'
FACES = [('bold', '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', 36), ('regular', '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', 24)]
ATLAS_W = 1024
PAD = 1


def codepoints():
    cps = list(range(0x20, 0x7F)) + list(range(0xA0, 0x180)) + list(range(0x400, 0x460))
    cps += [0x2013, 0x2014, 0x2018, 0x2019, 0x201A, 0x201C, 0x201D, 0x201E, 0x2022, 0x2026,
            0x2039, 0x203A, 0x20AC, 0x266A, 0x266B]
    # GB2312 level-1 + level-2 hanzi (qu 16-87, 6763 chars)
    # + CJK punctuation/fullwidth forms
    for qu in range(16, 88):
        for wei in range(1, 95):
            try:
                ch = bytes([qu + 0xA0, wei + 0xA0]).decode('gb2312')
            except UnicodeDecodeError:
                continue
            cps.append(ord(ch))
    cps += list(range(0x3000, 0x3040)) + list(range(0xFF00, 0xFF65))
    # Simplified extension beyond GB2312: Table of General Standard
    # Chinese Characters (通用规范汉字表) chars not in GB2312, plus
    # simplified outputs of the Traditional->Simplified table
    # (apps/cluster_lyrics/simplify.js) and common name chars, so
    # converted lyrics always render. Traditional glyphs are not
    # baked: display text is converted to Simplified first.
    cps += [ord(c) for c in (
        '丏乂乸亶亸亹伈伋伡伣伭伾佁佖佸佺佽侁侂侘侭侴侹俍俙俫俵俶倓倕倞倧倴倻偁偓偡偭偰偲傃傉傒傕傤僇僎僔僰儦儳儴冏冔冮凓凘刬刾剅' +
        '剋剕剟劄劼勍勔勚勠匜匼卬厐厖厾叆叇叕叚吽呇呣咇咉咍咡咥咺哃哢哱唝唡唵啫啯啰啴喆喤嗐嗞嘚嘡噀噂噇嚄嚚嚭囷圌圐圙圢圫圲坉坋坒' +
        '坥坬坰坽垈垍垎垏垕垙垚垞垟垯垱垵垺垾垿埆埇埌埗埪埫埵埼堃堉堌堎堐堧堨堲堼堽堾塅塆塝塱墈墐墕墘墡墣墦壸夐夬奓奡奭妘妧妭姈姞' +
        '姤姮姱姶姽娀娵婌婍婘婞婠婤婫婳婻婼媂媄媆媓媖媞媭媱嫄嫕嫚嫪嫭嫽嬛嬥嬬嬿孅孖宧宬寁尨尪屃屼屾岊岞岠岨峂峃峗峘峛峣峧峱峿崀崁' +
        '崄崌崒崚崟崡崶崿嵁嵅嵎嵖嵚嵲嶅嶍嶒嶓嶟嶦嶲巇巉帡帨幖幪庤庱庼廆廋廙弆弇弢弨弶弸彟彧彨徛忞忳忺恓恔悆悈悢悮悰惇惎惔惙惛愃愐' +
        '愔愭慆慥慬慭憕憙憭憺戣戭戯扂扅扆扊扞扺扽抃抔拃拤挓挜挦捝捯捽掞揕揳揾搄搒摏摛摴摽擜擿攽敔敚敩斝斠斶旐旞旴旵旸旻旿昄昇昈昉' +
        '昒昡昣昤昪昫昳昺昽晅晊晐晙晞晢晪晫晱暅暕暲暵暶暿曈曌朏朓朳朸杄杕杙杧杻枅枍枲枹柈柊柖柷栐栒栟栴栻桪桯桲桹梌梠梣梴梼梽梾梿' +
        '棁棐棓棤棨棪棫棬棻棽椀椆椑椓椝椢椪椫椮椸楒楙楩楪楯榃榅榑榖榝榰槃槚槜槱橑橞橦檞櫆欂欸欻歅殣毌毐毶氾氿汈汋汧汫汭沄沇沘沚沨' +
        '沺泂泃泇泙泚泜洈洑洓洘洢洣洨洭洴洸洺洿浉浐浕浛浟浡浥浬浭浰浲涄涍涐涘涚涢涴淏淜淟淯淴渟渰渼湉湑湜湝湣湲湴溁溇溍溚溞溠溦溵' +
        '溹滃滆滉滍滘滧滪滫漈漋漖漦漴漷漹漻漼潏潖潟潩潵潽潾澂澛澥澪澭澴澼澽濋濩瀌瀍瀔瀱瀼灈灪炆炌炘炟炣烔烜烝烠烶烺烻焆焌焗焜焞煁' +
        '煃煋煓煟煴熇熛熜熥熻燊燋燏燚爇爔爚爟牁牂牚牤牥牴牻犇犨狉狝猄猇猯猰猺獴玃玒玓玕玘玙玚玞玠玡玤玥玦玭玱玶玹玼玿珅珇珋珌珒珕' +
        '珖珛珝珢珣珦珪珫珰珵珷珸珹珺珽琀琄琇琈琎琔琟琡琤琫琭琯琲瑀瑂瑃瑄瑅瑆瑑瑓瑔瑖瑝瑢瑧瑨瑬瑱瑳瑸璆璈璒璘璟璠璥璪璬璮璱璲瓀瓖' +
        '瓘瓻甗甡甦甪畖畤畬畯疁疍疐疢疭痓瘆癗癿皕皛皞皦皭盉盦盷眊眬睄睎瞆瞋瞫瞭矞矰矻矼砄砆砠砫砮砵硁硊硍硔硙硚硵硿碃碈碏碨碶磏磜' +
        '磡磹磻礌礵祃祇祊祋祎祏祐祕祲祼祾禋禒禔禘禛禤秬秾稌稑稙穄穙穜穞穟窅窊窎窣窸竑竘竫笯筀筜筤筥筦筶筼筿箓箖篯簃簉簕簝簠簰籥粿' +
        '糒糵絜縆縠縢繄纮纴纻纼绖绤绬绹缊缐缞罍罶罽羑羓羕羖羱翀翂翃翈翙翚翛翯翷翾耇耏耑耤耰肸胈胠胣脟脩脿腒腘腨腯膙臑臜舠舥舲艅艎' +
        '芃芠芣芼苉苧苾茀茋茓茝茽荁荄荓荖荙荝莙莝莿菂菉菍菼萚萣萩萳萹葎葖葰葴蒀蒄蒏蒐蒟蒨蒱蒻蓂蓇蓏蓢蔀蔂蔃蔈蔊蕗蕰薁薢薳薸薿藟藠' +
        '藦藨蘘虒虓虤虷虸蚃蚄蚆蚲蛃蜎蜐蝘蝲螀螠螣螱蟏蟫蠋衃衎衒衠衹袆袗袪袯裈裛褕褟褯襕襚襜襫觃觍觟觭觱觿訄訚詟讬讱讻诇诐诪谉谞谼' +
        '谿豨豮貆贠赑赒赗赟赪趯跂跐跱跶踒踦踶蹅蹐蹚蹜蹢蹽蹾轪辀辌辒辿迺逴遆遹邘邠邨邲邽邿郃郈郚郤郪郿鄀鄃鄅鄌鄑鄗鄘鄚鄜鄠鄫酂酅酦' +
        '酺醨醾釐鋆钑钖钘铇铏铓铔铚铦铻锜锠锧锳锽镃镈镋镕镚镠镮镴镵闬闿阇阓阘阛陎陑陞陦隃隩隺雊雱霅霡霨靐靔靬靰靸靺靽靿鞁鞡鞧鞨鞬' +
        '鞮鞳韂韨颋颎颒颕颙颣飏飐飔飖飗饤饦饳饸饹饻饾馂馃馉馌馎馝馞馧驲骃骉骍骎骔骕骙骦髃髎髢髽鬒鬘鬶鬷魆魋鱽鱾鲀鲃鲄鲉鲊鲌鲏鲓鲖' +
        '鲗鲘鲙鲝鲪鲬鲯鲹鲾鲿鳀鳁鳂鳈鳉鳑鳒鳚鳛鳠鳡鳣鳤鸤鸧鸮鸰鸴鸻鸼鹀鹍鹐鹒鹓鹔鹖鹙鹝鹟鹠鹡鹢鹥鹮鹯鹲鹴麀麑麖麣麤麹麺黇黡鼌鼒鼩' +
        '鼫鼱齁齇齉龁龂龘龢鿍鿎鿏')]
    return sorted(set(c for c in cps if c != 0xAD))


def bake(file, size):
    font = ImageFont.truetype(file if os.path.isabs(file) else os.path.join(FONT_DIR, file), size, index=2)
    ascent, descent = font.getmetrics()
    glyphs, cells, x, y, row_h = {}, [], 0, 0, 0
    for cp in codepoints():
        ch = chr(cp)
        adv = int(round(font.getlength(ch)))
        box = font.getbbox(ch, anchor='ls')
        gw, gh = max(0, box[2] - box[0]), max(0, box[3] - box[1])
        if gw == 0 or gh == 0:
            glyphs[cp] = [0, 0, 0, 0, 0, 0, adv]
            continue
        if x + gw + PAD > ATLAS_W:
            x, y, row_h = 0, y + row_h + PAD, 0
        glyphs[cp] = [x, y, gw, gh, box[0], box[1], adv]
        cells.append((ch, x, y, box))
        x += gw + PAD
        row_h = max(row_h, gh)
    height = y + row_h + PAD
    atlas = Image.new('L', (ATLAS_W, height), 0)
    draw = ImageDraw.Draw(atlas)
    for ch, gx, gy, box in cells:
        draw.text((gx - box[0], gy - box[1]), ch, font=font, fill=255, anchor='ls')
    raw = atlas.tobytes()
    packed = bytes(((raw[i] >> 4) << 4) | (raw[i + 1] >> 4) if i + 1 < len(raw) else (raw[i] >> 4) << 4
                   for i in range(0, len(raw), 2))
    alpha = base64.b64encode(zlib.compress(packed, 9)).decode('ascii')
    return {'size': size, 'ascent': ascent, 'descent': descent, 'atlasW': ATLAS_W, 'atlasH': height,
            'alpha': alpha, 'glyphs': glyphs}


def main():
    faces = {name: bake(file, size) for name, file, size in FACES}
    body = json.dumps(faces, separators=(',', ':'), sort_keys=True)
    with open(OUT, 'w', encoding='ascii', newline='\n') as out:
        out.write("'use strict';\n// Generated by tools/bake_lyric_font.py from Noto Sans CJK SC. Do not edit.\n")
        out.write('module.exports = ' + body + ';\n')
    print('%s: %d KiB, %d glyphs per face' % (OUT, os.path.getsize(OUT) // 1024, len(codepoints())))


if __name__ == '__main__':
    main()
