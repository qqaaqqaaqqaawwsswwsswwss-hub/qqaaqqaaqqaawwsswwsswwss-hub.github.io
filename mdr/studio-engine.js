/* ═══════════════════════════════════════════════════════════════
   MDR Engine — JavaScript
   محرك مصغّر يعمل بالمتصفح/WebView لتشغيل أكواد MDR
   يدعم: let, fn, if/else, while, return, print, random, push/pop,
          القوائم، المقارنات، الحساب، النصوص العربية
   ⚠️ محرك تعليمي — ليس بديلاً عن مترجم Python الكامل
   ═══════════════════════════════════════════════════════════════ */

const MDR = (() => {
  'use strict';

  // ═══ 1. المحلل اللفظي ═══
  const KEYWORDS = new Set(['let','fn','if','else','while','return','true','false','pure']);

  const SYMBOLS = {
    '+':'PLUS','-':'MINUS','*':'STAR','/':'SLASH','%':'PCT',
    '(':'LP',')':'RP','{':'LB','}':'RB','[':'LBK',']':'RBK',
    ',':'COMMA',';':'SEMI',':':'COLON','=':'EQ','<':'LT','>':'GT','!':'NOT',
  };
  const TWO = {'==':'EQEQ','!=':'NEQ','<=':'LE','>=':'GE','&&':'AND','||':'OR','->':'ARROW','=>':'FATARROW'};

  class MdrError extends Error {
    constructor(msg, line) { super(msg); this.line = line; this.name = 'MdrError'; }
  }

  function tokenize(src) {
    const toks = [];
    let i = 0, ln = 1, n = src.length;

    while (i < n) {
      const c = src[i];

      if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
      if (c === '\n') { ln++; i++; continue; }

      // تعليقات
      if (c === '/' && src[i+1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '#') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && src[i+1] === '*') {
        i += 2;
        while (i + 1 < n && !(src[i] === '*' && src[i+1] === '/')) { if (src[i] === '\n') ln++; i++; }
        i += 2; continue;
      }

      // أرقام (عربية وهندية وأمريكية)
      if (/[0-9٠-٩۰-۹]/.test(c)) {
        let s = i;
        while (i < n && /[0-9٠-٩۰-۹._]/.test(src[i])) {
          if (/[٠-٩۰-۹]/.test(src[i])) { i++; continue; }
          i++;
        }
        // نُنشئ النص ونحافظ على الفاصلة العشرية
        const raw = src.slice(s, i).replace(/_/g, '');
        const norm = raw.replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
                        .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0));
        // 7.0 يجب أن يبقى float — نفحص إذا فيه نقطة
        const isFloat = norm.includes('.');
        const val = isFloat ? parseFloat(norm) : parseInt(norm, 10);
        toks.push({t: isFloat ? 'FLT' : 'NUM', v:val, ln});
        continue;
      }

      // نصوص
      if (c === '"' || c === "'") {
        const q = c; i++; let s = i; const buf = [];
        while (i < n && src[i] !== q) {
          if (src[i] === '\\' && i+1 < n) {
            const nx = src[i+1];
            buf.push({'n':'\n','t':'\t','\\':'\\','"':'"',"'":"'"}[nx] ?? nx);
            i += 2; continue;
          }
          if (src[i] === '\n') ln++;
          buf.push(src[i]); i++;
        }
        if (i >= n) throw new MdrError('سلسلة نصية غير مغلقة', ln);
        i++;
        toks.push({t:'STR', v:buf.join(''), ln});
        continue;
      }

      // معرّفات (عربي + إنجليزي)
      if (/[\p{L}_]/u.test(c)) {
        let s = i;
        while (i < n && /[\p{L}\p{N}_]/u.test(src[i])) i++;
        const w = src.slice(s, i);
        toks.push(KEYWORDS.has(w) ? {t:w.toUpperCase(), v:w, ln} : {t:'ID', v:w, ln});
        continue;
      }

      const two = src.slice(i, i+2);
      if (TWO[two]) { toks.push({t:TWO[two], v:two, ln}); i += 2; continue; }
      if (SYMBOLS[c]) { toks.push({t:SYMBOLS[c], v:c, ln}); i++; continue; }

      throw new MdrError(`رمز غير معروف: ${c}`, ln);
    }

    toks.push({t:'EOF', v:null, ln});
    return toks;
  }

  // ═══ 2. المحلل النحوي ═══
  class Parser {
    constructor(toks) { this.toks = toks; this.i = 0; }
    peek(k=0) { return this.toks[Math.min(this.i+k, this.toks.length-1)]; }
    next() { return this.toks[this.i++]; }
    accept(t) { if (this.peek().t === t) { return this.next(); } return null; }
    expect(t, msg) {
      if (this.peek().t !== t) throw new MdrError(msg || `متوقع ${t}، وجدت ${this.peek().t}`, this.peek().ln);
      return this.next();
    }

    parseProgram() {
      const stmts = [];
      while (this.peek().t !== 'EOF') stmts.push(this.parseStmt());
      return {type:'Program', stmts};
    }

    parseBlock() {
      this.expect('LB', 'متوقع {');
      const stmts = [];
      while (this.peek().t !== 'RB' && this.peek().t !== 'EOF') stmts.push(this.parseStmt());
      this.expect('RB', 'متوقع }');
      return stmts;
    }

    parseStmt() {
      const t = this.peek();

      if (t.t === 'FN') return this.parseFn();
      if (t.t === 'LET') {
        this.next();
        const name = this.expect('ID', 'متوقع اسم متغير').v;
        let ty = null;
        if (this.accept('COLON')) ty = this.expect('ID').v;
        this.expect('EQ', 'متوقع =');
        const e = this.parseExpr();
        this.accept('SEMI');
        return {type:'Let', name, ty, e, ln:t.ln};
      }
      if (t.t === 'IF') {
        this.next();
        const cond = this.parseExpr();
        const then = this.parseBlock();
        let els = null;
        if (this.peek().t === 'ELSE') { this.next(); els = this.parseBlock(); }
        return {type:'If', cond, then, els, ln:t.ln};
      }
      if (t.t === 'WHILE') {
        this.next();
        const cond = this.parseExpr();
        const body = this.parseBlock();
        return {type:'While', cond, body, ln:t.ln};
      }
      if (t.t === 'RETURN') {
        this.next();
        const e = (this.peek().t === 'RB' || this.peek().t === 'SEMI') ? null : this.parseExpr();
        this.accept('SEMI');
        return {type:'Ret', e, ln:t.ln};
      }

      // إسناد أو تعبير
      const e = this.parseExpr();
      if (this.peek().t === 'EQ') {
        this.next();
        const rhs = this.parseExpr();
        this.accept('SEMI');
        if (e.type !== 'Ident' && e.type !== 'Index')
          throw new MdrError('لا يمكن الإسناد لهذا التعبير', t.ln);
        return {type:'Assign', tgt:e, e:rhs, ln:t.ln};
      }
      this.accept('SEMI');
      return {type:'ExprStmt', e, ln:t.ln};
    }

    parseFn() {
      this.expect('FN');
      const name = this.expect('ID', 'متوقع اسم الدالة').v;
      this.expect('LP', 'متوقع (');
      const params = [];
      while (this.peek().t !== 'RP') {
        const pn = this.expect('ID', 'متوقع بارامتر').v;
        let pt = 'auto';
        if (this.accept('COLON')) pt = this.expect('ID').v;
        params.push({name:pn, type:pt});
        if (!this.accept('COMMA')) break;
      }
      this.expect('RP', 'متوقع )');
      let rettype = 'auto';
      if (this.accept('ARROW')) rettype = this.expect('ID').v;
      const body = this.parseBlock();
      return {type:'FnDef', name, params, rettype, body};
    }

    // Pratt
    parseExpr(minBp = 0) {
      let left = this.parsePrefix();
      for (;;) {
        const t = this.peek();
        const bp = BP[t.t];
        if (!bp || bp.lbp < minBp) break;
        this.next();
        const right = this.parseExpr(bp.rbp);
        left = {type:'BinOp', op:t.t, l:left, r:right, ln:t.ln};
      }
      return left;
    }

    parsePrefix() {
      const t = this.next();
      if (t.t === 'NUM') return {type:'Num', v:t.v, isFloat:false, ln:t.ln};
      if (t.t === 'FLT') return {type:'Num', v:t.v, isFloat:true, ln:t.ln};
      if (t.t === 'STR') return {type:'Str', v:t.v, ln:t.ln};
      if (t.t === 'TRUE') return {type:'Bool', v:true, ln:t.ln};
      if (t.t === 'FALSE') return {type:'Bool', v:false, ln:t.ln};
      if (t.t === 'ID') {
        if (this.peek().t === 'LP') return this.parseCall(t.v, t.ln);
        // فهرسة على معرّف: ق[0] أو م["مفتاح"]
        if (this.peek().t === 'LBK') {
          this.next();
          const idx = this.parseExpr();
          this.expect('RBK', 'متوقع ]');
          let node = {type:'Index', tgt:{type:'Ident', name:t.v, ln:t.ln}, idx, ln:t.ln};
          // دعم السلسلة: م["x"][0]
          while (this.peek().t === 'LBK') {
            this.next();
            const idx2 = this.parseExpr();
            this.expect('RBK', 'متوقع ]');
            node = {type:'Index', tgt:node, idx:idx2, ln:t.ln};
          }
          return node;
        }
        return {type:'Ident', name:t.v, ln:t.ln};
      }
      if (t.t === 'LP') {
        const e = this.parseExpr();
        this.expect('RP', 'متوقع )');
        return e;
      }
      if (t.t === 'LBK') {
        const items = [];
        while (this.peek().t !== 'RBK') {
          items.push(this.parseExpr());
          if (!this.accept('COMMA')) break;
        }
        this.expect('RBK', 'متوقع ]');
        return {type:'List', items, ln:t.ln};
      }
      if (t.t === 'MINUS') return {type:'UnOp', op:'MINUS', e:this.parseExpr(70), ln:t.ln};
      if (t.t === 'NOT') return {type:'UnOp', op:'NOT', e:this.parseExpr(70), ln:t.ln};
      throw new MdrError(`تعبير غير متوقع: ${t.v ?? t.t}`, t.ln);
    }

    parseCall(name, ln) {
      this.expect('LP');
      const args = [];
      while (this.peek().t !== 'RP') {
        args.push(this.parseExpr());
        if (!this.accept('COMMA')) break;
      }
      this.expect('RP', 'متوقع )');
      let node = {type:'Call', name, args, ln};
      // سلسلة فهرسة بعد الاستدعاء: db_query(...)[0]["x"]
      while (this.peek().t === 'LBK') {
        this.next();
        const idx = this.parseExpr();
        this.expect('RBK', 'متوقع ]');
        node = {type:'Index', tgt:node, idx, ln};
      }
      return node;
    }
  }

  const BP = {
    OR:  {lbp:10, rbp:11},
    AND: {lbp:20, rbp:21},
    EQEQ:{lbp:30, rbp:31}, NEQ:{lbp:30, rbp:31},
    LT:  {lbp:40, rbp:41}, GT:{lbp:40, rbp:41}, LE:{lbp:40, rbp:41}, GE:{lbp:40, rbp:41},
    PLUS:{lbp:50, rbp:51}, MINUS:{lbp:50, rbp:51},
    STAR:{lbp:60, rbp:61}, SLASH:{lbp:60, rbp:61}, PCT:{lbp:60, rbp:61},
  };

  // ═══ 3. المفسّر ═══
  class ReturnSig { constructor(v) { this.v = v; } }

  // إشارة داخلية: البرنامج طلب إدخالاً غير متوفر بعد
  class NeedInput {
    constructor(prompt, idx) { this.prompt = prompt; this.idx = idx; this.isNeedInput = true; }
  }

  class Interp {
    constructor(inputs, seed) {
      this.out = [];
      this.fns = {};
      this.global = {};
      this.steps = 0;
      this.maxSteps = 8_000_000;   // حماية من الحلقات اللانهائية
      this.floatSet = new WeakSet();
      this.dbs = {};
      this.nextDb = 0;
      this.inputs = inputs || [];
      this.inputIdx = 0;
      // PRNG حتمي (mulberry32) — نفس البذرة تعطي نفس التسلسل
      let a = (seed >>> 0) || 0x9e3779b9;
      this.rng = () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    // تحويل إدخال المستخدم النصي إلى نوع مناسب
    coerceInput(raw) {
      if (raw === null || raw === undefined) return '';
      const s = String(raw).trim();
      // نطبّع الأرقام العربية-الهندية
      const ar = '٠١٢٣٤٥٦٧٨٩';
      let norm = '';
      for (const ch of s) {
        const i = ar.indexOf(ch);
        norm += i >= 0 ? String(i) : ch;
      }
      if (/^-?\d+$/.test(norm)) return parseInt(norm, 10);
      if (/^-?\d+\.\d+$/.test(norm)) return parseFloat(norm);
      return s;
    }

    emit(s) { this.out.push(s); }

    run(prog) {
      for (const s of prog.stmts) {
        if (s.type === 'FnDef') this.fns[s.name] = s;
      }
      for (const s of prog.stmts) {
        if (s.type !== 'FnDef') this.exec(s, this.global);
      }
      return this.out.join('\n');
    }

    tick(ln) {
      if (++this.steps > this.maxSteps)
        throw new MdrError('تجاوز حد التنفيذ — قد تكون هناك حلقة لا نهائية', ln);
    }

    exec(node, env) {
      this.tick(node.ln);
      switch (node.type) {
        case 'Let':
          env[node.name] = this.eval(node.e, env);
          return;
        case 'Assign': {
          const val = this.eval(node.e, env);
          if (node.tgt.type === 'Ident') {
            // نبحث عن النطاق الذي يملك المتغير (لا ننشئ ظلاً جديداً)
            let sc = env;
            while (sc && !Object.prototype.hasOwnProperty.call(sc, node.tgt.name) && Object.getPrototypeOf(sc)) sc = Object.getPrototypeOf(sc);
            sc[node.tgt.name] = val;
          }
          else {
            const arr = this.eval(node.tgt.tgt, env);
            const idx = this.eval(node.tgt.idx, env);
            arr[idx] = val;
          }
          return;
        }
        case 'If':
          if (this.truthy(this.eval(node.cond, env))) {
            const e2 = Object.create(env);
            for (const s of node.then) this.exec(s, e2);
          } else if (node.els) {
            const e2 = Object.create(env);
            for (const s of node.els) this.exec(s, e2);
          }
          return;
        case 'While': {
          let guard = 0;
          while (this.truthy(this.eval(node.cond, env))) {
            this.tick(node.ln);
            const e2 = Object.create(env);
            for (const s of node.body) this.exec(s, e2);
            // نسخ التعديلات للخارج
            for (const k of Object.keys(e2)) env[k] = e2[k];
            if (++guard > 2_000_000) throw new MdrError('حلقة while تجاوزت الحد', node.ln);
          }
          return;
        }
        case 'Ret':
          throw new ReturnSig(node.e ? this.eval(node.e, env) : null);
        case 'FnDef':
          return;
        case 'ExprStmt':
          this.eval(node.e, env);
          return;
        default:
          this.eval(node, env);
      }
    }

    truthy(v) {
      if (v === null || v === undefined) return false;
      if (v === false) return false;
      if (typeof v === 'number') return v !== 0;
      if (typeof v === 'string') return v.length > 0;
      return true;
    }

    eval(node, env) {
      this.tick(node.ln);
      switch (node.type) {
        case 'Num': return node.v;
        case 'Str': return node.v;
        case 'Bool': return node.v;
        case 'List': return node.items.map(x => this.eval(x, env));
        case 'Ident': {
          if (node.name in env) return env[node.name];
          if (['print','len','str','int','abs','min','max','range','random','push','pop','input','db_open','db_exec','db_query','db_close'].includes(node.name))
            return {__builtin: node.name};
          throw new MdrError(`متغير غير معروف: ${node.name}`, node.ln);
        }
        case 'Index': {
          const t = this.eval(node.tgt, env);
          const idx = this.eval(node.idx, env);
          if (Array.isArray(t)) return t[idx];
          if (typeof t === 'string') return t[idx];
          if (t && typeof t === 'object') return t[idx];   // صف قاعدة بيانات
          throw new MdrError('فهرسة على نوع غير مدعوم', node.ln);
        }
        case 'UnOp': {
          const v = this.eval(node.e, env);
          if (node.op === 'MINUS') return -v;
          return !this.truthy(v);
        }
        case 'BinOp': {
          const lv = this.eval(node.l, env), rv = this.eval(node.r, env);
          const intA = typeof lv === 'number' && !this.floatSet.has(node.l);
          const intB = typeof rv === 'number' && !this.floatSet.has(node.r);
          // نسجّل الأنواع العشرية
          if (typeof lv === 'number' && node.l.isFloat) this.floatSet.add(node.l);
          if (typeof rv === 'number' && node.r.isFloat) this.floatSet.add(node.r);
          return this.binop(node.op, lv, rv, node.ln,
                            !(node.l.isFloat) && !(node.r.isFloat));
        }
        case 'Call': return this.call(node, env);
        default: throw new MdrError(`عقدة غير معروفة: ${node.type}`, node.ln);
      }
    }

    binop(op, a, b, ln, isIntPair) {
      try {
        switch (op) {
          case 'PLUS':
            if (typeof a === 'string' || typeof b === 'string') {
              if (typeof a === 'string' && typeof b === 'string') return a + b;
              throw new MdrError(`لا يمكن جمع ${typeof a} مع ${typeof b}`, ln);
            }
            return a + b;
          case 'MINUS': return a - b;
          case 'STAR': return a * b;
          case 'SLASH':
            if (b === 0) throw new MdrError('قسمة على صفر', ln);
            if (isIntPair === undefined) isIntPair = Number.isInteger(a) && Number.isInteger(b);
            return isIntPair ? Math.trunc(a / b) : a / b;
          case 'PCT':
            if (b === 0) throw new MdrError('باقي على صفر', ln);
            return a % b;
          case 'EQEQ': return a === b;
          case 'NEQ': return a !== b;
          case 'LT': return a < b;
          case 'GT': return a > b;
          case 'LE': return a <= b;
          case 'GE': return a >= b;
          case 'AND': return this.truthy(a) && this.truthy(b);
          case 'OR': return this.truthy(a) || this.truthy(b);
        }
      } catch (e) {
        if (e instanceof MdrError) throw e;
        throw new MdrError(`خطأ في ${op}: ${e.message}`, ln);
      }
      throw new MdrError(`عملية غير معروفة: ${op}`, ln);
    }

    call(node, env) {
      const name = node.name;
      const args = node.args.map(a => this.eval(a, env));
      const ln = node.ln;

      switch (name) {
        case 'print':
          this.emit(args.map(a => this.fmt(a)).join(' '));
          return null;
        case 'len': {
          const v = args[0];
          if (Array.isArray(v) || typeof v === 'string') return v.length;
          throw new MdrError('len() تحتاج قائمة أو نصاً', ln);
        }
        case 'str': return this.fmt(args[0]);
        case 'int': return Math.trunc(Number(args[0])) || 0;
        case 'abs': return Math.abs(args[0]);
        case 'min': return Array.isArray(args[0]) ? Math.min(...args[0]) : Math.min(...args);
        case 'max': return Array.isArray(args[0]) ? Math.max(...args[0]) : Math.max(...args);
        case 'range': {
          const n = args[0];
          if (n > 1_000_000) throw new MdrError('range() كبيرة جداً — الحد 1,000,000', ln);
          return Array.from({length:n}, (_,i) => args[1] !== undefined ? args[1]+i : i);
        }
        case 'random': {
          const lo = args[0] ?? 0, hi = args[1] ?? 100;
          return Math.floor(this.rng() * (hi - lo + 1)) + lo;
        }
        case 'push': args[0].push(args[1]); return null;
        case 'pop': return args[0].pop();
        case 'input': {
          // تفاعل حقيقي: نسحب من مخزن المدخلات، وإن فرغ نرفع طلباً للمحرك
          const prompt = args[0] !== undefined ? this.fmt(args[0]) : '';
          if (this.inputIdx < this.inputs.length) {
            const raw = this.inputs[this.inputIdx++];
            return this.coerceInput(raw);
          }
          throw new NeedInput(prompt, this.inputIdx);
        }
        case 'db_open': {
          const k = this.nextDb++;
          this.dbs[k] = new MiniDB();
          return k;
        }
        case 'db_exec': {
          const db = this.dbs[args[0]];
          if (!db) throw new MdrError('مقبض قاعدة بيانات غير صالح: ' + args[0], ln);
          return db.exec(args[1], args[2] || []);
        }
        case 'db_query': {
          const db = this.dbs[args[0]];
          if (!db) throw new MdrError('مقبض قاعدة بيانات غير صالح: ' + args[0], ln);
          return db.query(args[1], args[2] || []);
        }
        case 'db_close': {
          delete this.dbs[args[0]];
          return null;
        }
      }

      const fn = this.fns[name];
      if (!fn) throw new MdrError(`دالة غير معروفة: ${name}`, ln);
      if (args.length !== fn.params.length)
        throw new MdrError(`'${name}' تتوقع ${fn.params.length} وسيطاً، أُعطي ${args.length}`, ln);

      const fenv = Object.create(this.global);
      fn.params.forEach((p, i) => { fenv[p.name] = args[i]; });
      try {
        for (const s of fn.body) this.exec(s, fenv);
      } catch (e) {
        if (e instanceof ReturnSig) return e.v;
        throw e;
      }
      return null;
    }

    fmt(v) {
      if (v === null || v === undefined) return 'null';
      if (Array.isArray(v)) return '[' + v.map(x => this.fmt(x)).join(', ') + ']';
      if (typeof v === 'boolean') return v ? 'true' : 'false';
      return String(v);
    }
  }


  // ═══ SQLite مصغّر — يغطي CREATE/INSERT/SELECT/UPDATE/DELETE ═══
  class MiniDB {
    constructor() { this.tables = {}; }

    _parseCreate(sql) {
      const m = sql.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\p{L}\p{N}_]+)\s*\(([^)]+)\)/u);
      if (!m) throw new Error('CREATE TABLE غير مدعوم');
      const name = m[1];
      const cols = m[2].split(',').map(c => {
        const p = c.trim().split(/\s+/);
        return {name: p[0], type: p[1] || 'TEXT', pk: /PRIMARY\s+KEY/i.test(c)};
      });
      this.tables[name] = {cols, rows: [], nextId: 1};
      return name;
    }

    _parseInsert(sql, params) {
      const m = sql.match(/INSERT\s+INTO\s+([\p{L}\p{N}_]+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/u);
      if (!m) throw new Error('INSERT غير مدعوم');
      const [, table, colsRaw, valsRaw] = m;
      const cols = colsRaw.split(',').map(s => s.trim());
      const vals = valsRaw.split(',').map(s => s.trim());
      const t = this.tables[table];
      if (!t) throw new Error('جدول غير موجود: ' + table);

      const row = {};
      let pi = 0;
      vals.forEach((v, i) => {
        if (v === '?') row[cols[i]] = params[pi++];
        else if (/^'.*'$/.test(v)) row[cols[i]] = v.slice(1,-1);
        else if (/^-?\d+$/.test(v)) row[cols[i]] = parseInt(v,10);
        else row[cols[i]] = v;
      });
      // id تلقائي
      const idCol = t.cols.find(c => c.pk) || t.cols.find(c => c.name === 'id');
      if (idCol && row[idCol.name] === undefined) row[idCol.name] = t.nextId++;
      t.rows.push(row);
      return 1;
    }

    _parseSelect(sql, params) {
      // SELECT COUNT(*) AS ن FROM t [WHERE cond]
      let m = sql.match(/SELECT\s+COUNT\(\*?\)\s+AS\s+([\p{L}\p{N}_]+)\s+FROM\s+([\p{L}\p{N}_]+)\s*(?:WHERE\s+(.+))?/u);
      if (!m) m = sql.match(/SELECT\s+COUNT\(\*\)\s+AS\s+([\p{L}\p{N}_]+)\s+FROM\s+([\p{L}\p{N}_]+)\s*(?:WHERE\s+(.+))?/u);
      if (m) {
        const [, alias, table, where] = m;
        const t = this.tables[table];
        if (!t) throw new Error('جدول غير موجود: ' + table);
        const rows = where ? this._filter(t.rows, where, params) : t.rows;
        const res = {}; res[alias] = rows.length;
        return [res];
      }

      // SELECT cols FROM t [WHERE cond] [ORDER BY col]
      m = sql.match(/SELECT\s+([\p{L}\p{N}_*,\s]+)\s+FROM\s+([\p{L}\p{N}_]+)\s*(?:WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+([\p{L}\p{N}_]+))?$/u);
      if (!m) throw new Error('SELECT غير مدعوم: ' + sql.slice(0,50));
      const [, colsRaw, table, where, orderBy] = m;
      const t = this.tables[table];
      if (!t) throw new Error('جدول غير موجود: ' + table);

      let rows = where ? this._filter(t.rows, where, params) : t.rows.slice();
      if (orderBy) rows.sort((a,b) => (a[orderBy] > b[orderBy] ? 1 : -1));

      const cols = colsRaw.trim() === '*' ? null : colsRaw.split(',').map(s => s.trim());
      return rows.map(r => {
        if (!cols) return {...r};
        const o = {};
        cols.forEach(c => { o[c] = r[c]; });
        return o;
      });
    }

    _filter(rows, where, params) {
      // يدعم: col = ? / col = 'x' / col = 1
      const m = where.match(/([\p{L}\p{N}_]+)\s*=\s*(\?|'[^']*'|-?\d+)/u);
      if (!m) throw new Error('WHERE غير مدعوم: ' + where);
      const [, col, valRaw] = m;
      let val = valRaw;
      if (valRaw === '?') val = params[0];
      else if (/^'.*'$/.test(valRaw)) val = valRaw.slice(1,-1);
      else if (/^-?\d+$/.test(valRaw)) val = parseInt(valRaw,10);
      return rows.filter(r => r[col] == val);
    }

    _parseUpdate(sql, params) {
      const m = sql.match(/UPDATE\s+([\p{L}\p{N}_]+)\s+SET\s+([\p{L}\p{N}_]+)\s*=\s*(\?|'[^']*'|-?\d+)(?:\s+WHERE\s+(.+))?/u);
      if (!m) throw new Error('UPDATE غير مدعوم');
      const [, table, col, valRaw, where] = m;
      const t = this.tables[table];
      if (!t) throw new Error('جدول غير موجود: ' + table);
      // نستهلك معامل واحد فقط إذا كانت القيمة مكتوبة كـ?
      const used = valRaw === '?' ? 1 : 0;
      let val = valRaw === '?' ? params[0]
              : /^'.*'$/.test(valRaw) ? valRaw.slice(1,-1)
              : parseInt(valRaw,10);
      const rows = where ? this._filter(t.rows, where, params.slice(used)) : t.rows;
      rows.forEach(r => { r[col] = val; });
      return rows.length;
    }

    _parseDelete(sql, params) {
      const m = sql.match(/DELETE\s+FROM\s+([\p{L}\p{N}_]+)(?:\s+WHERE\s+(.+))?/u);
      if (!m) throw new Error('DELETE غير مدعوم');
      const [, table, where] = m;
      const t = this.tables[table];
      if (!t) throw new Error('جدول غير موجود: ' + table);
      if (!where) { const n = t.rows.length; t.rows = []; return n; }
      const doomed = this._filter(t.rows, where, params);
      t.rows = t.rows.filter(r => !doomed.includes(r));
      return doomed.length;
    }

    exec(sql, params = []) {
      const s = sql.trim();
      if (/^CREATE\s+TABLE/i.test(s)) { this._parseCreate(s); return 0; }
      if (/^INSERT/i.test(s)) return this._parseInsert(s, params);
      if (/^UPDATE/i.test(s)) return this._parseUpdate(s, params);
      if (/^DELETE/i.test(s)) return this._parseDelete(s, params);
      throw new Error('أمر SQL غير مدعوم: ' + s.slice(0,30));
    }

    query(sql, params = []) {
      if (/^SELECT/i.test(sql.trim())) return this._parseSelect(sql.trim(), params);
      throw new Error('query() يحتاج SELECT');
    }
  }

  // ═══ 4. واجهة عامة ═══
  // run(src, {inputs: [...], seed: N})
  // يرجع ok/out/ms، أو needsInput:{prompt, idx} إذا احتاج إدخالاً
  function run(src, opts) {
    opts = opts || {};
    const t0 = performance.now();
    try {
      const toks = tokenize(src);
      const prog = new Parser(toks).parseProgram();
      const it = new Interp(opts.inputs || [], opts.seed || 1);
      const out = it.run(prog);
      return {ok:true, out, ms: performance.now() - t0, steps: it.steps};
    } catch (e) {
      if (e && e.isNeedInput) {
        return {ok:false, needsInput: {prompt: e.prompt, idx: e.idx}, ms: performance.now() - t0};
      }
      if (e instanceof MdrError) {
        return {ok:false, err: e.message, line: e.line, ms: performance.now() - t0};
      }
      return {ok:false, err: 'خطأ داخلي: ' + e.message, line: 0, ms: performance.now() - t0};
    }
  }

  return {run, tokenize, Parser, Interp, MdrError, NeedInput};
})();

// للاستخدام في Node
if (typeof module !== 'undefined') module.exports = MDR;
