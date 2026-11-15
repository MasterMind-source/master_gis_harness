"""Closed, typed pixel expression interpreter; no executable Python code is generated."""
import ast
import hashlib
import math
import re


class ExpressionError(Exception):
    """Expression rejection carrying a stable public code."""
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def require(condition, code, message):
    if not condition:
        raise ExpressionError(code, message)


class Expression:
    """Parse at most 1024 UTF-8 bytes, 128 Python AST nodes and 32 AST levels."""
    def __init__(self, text, identifiers):
        require(isinstance(text, str) and 0 < len(text.encode('utf-8')) <= 1024,
                'EXPRESSION_LIMIT', 'Expression must contain 1..1024 UTF-8 bytes')
        normalized = re.sub(r'!(?!=)', ' not ', text.replace('&&', ' and ').replace('||', ' or ')).strip()
        try:
            tree = ast.parse(normalized, mode='eval')
        except (SyntaxError, ValueError, RecursionError) as error:
            raise ExpressionError('EXPRESSION_PARSE_ERROR', 'Invalid finite expression syntax') from error
        count, depth = 0, 0
        pending = [(tree, 1)]
        allowed = (ast.Expression, ast.Constant, ast.Name, ast.Load, ast.UnaryOp,
                   ast.UAdd, ast.USub, ast.Not, ast.BinOp, ast.Add, ast.Sub, ast.Mult,
                   ast.Div, ast.Mod, ast.Compare, ast.Eq, ast.NotEq, ast.Lt, ast.LtE,
                   ast.Gt, ast.GtE, ast.BoolOp, ast.And, ast.Or, ast.Call)
        while pending:
            node, level = pending.pop()
            count += 1
            depth = max(depth, level)
            require(count <= 128 and depth <= 32, 'EXPRESSION_LIMIT', 'AST exceeds 128 nodes or 32 levels')
            require(type(node) in allowed, 'EXPRESSION_NOT_ALLOWED', 'Forbidden expression node')
            pending.extend((child, level + 1) for child in ast.iter_child_nodes(node))
        self.identifiers = set(identifiers)
        self.root, self.kind = self._type(tree.body)
        self.summary = {'nodes': count, 'depth': depth, 'sha256': hashlib.sha256(ast.dump(tree, include_attributes=False).encode()).hexdigest(), 'resultType': self.kind}

    def _type(self, node, sentinel=False):
        fail = 'EXPRESSION_NOT_ALLOWED'
        if type(node) is ast.Constant:
            require(type(node.value) in (int, float), fail, 'Only numeric constants are allowed')
            require(math.isfinite(node.value) and abs(node.value) <= 2**53, fail, 'Constants must be finite and within exact integer precision')
            return ('constant', float(node.value)), 'number'
        if type(node) is ast.Name:
            require(node.id in self.identifiers, fail, 'Unknown input identifier')
            return ('input', node.id), 'number'
        if type(node) is ast.Call:
            require(type(node.func) is ast.Name and not node.keywords, fail, 'Only named finite functions without keywords are allowed')
            name = node.func.id
            if name == 'nodata':
                require(sentinel and not node.args, fail, 'nodata() is only a direct where branch')
                return ('nodata',), 'number'
            if name == 'valid':
                require(len(node.args) == 1 and type(node.args[0]) is ast.Name and node.args[0].id in self.identifiers, fail, 'valid() requires one input ID')
                return ('valid', node.args[0].id), 'bool'
            require(name == 'where' and len(node.args) == 3, fail, 'Only where(), valid() and nodata() are allowed')
            c, ck = self._type(node.args[0])
            a, ak = self._type(node.args[1], True)
            b, bk = self._type(node.args[2], True)
            require(ck == 'bool' and ak == bk, fail, 'where requires a boolean condition and equal branch types')
            return ('where', c, a, b), ak
        if type(node) is ast.UnaryOp:
            value, kind = self._type(node.operand)
            require(kind == ('bool' if type(node.op) is ast.Not else 'number'), fail, 'Unary operand type mismatch')
            return ('unary', type(node.op).__name__, value), kind
        if type(node) is ast.BinOp:
            a, ak = self._type(node.left)
            b, bk = self._type(node.right)
            require(ak == bk == 'number', fail, 'Arithmetic requires numeric operands')
            return ('binary', type(node.op).__name__, a, b), 'number'
        if type(node) is ast.Compare:
            values = [self._type(n) for n in [node.left, *node.comparators]]
            require(all(k == 'number' for _, k in values), fail, 'Comparisons require numeric operands')
            return ('compare', tuple(type(op).__name__ for op in node.ops), tuple(v for v, _ in values)), 'bool'
        if type(node) is ast.BoolOp:
            values = [self._type(n) for n in node.values]
            require(all(k == 'bool' for _, k in values), fail, 'Logical operators require boolean operands')
            return ('logical', type(node.op).__name__, tuple(v for v, _ in values)), 'bool'
        raise ExpressionError(fail, 'Expression node is not allowed')

    def run(self, arrays, validity, active):
        """Return value/known arrays and selected arithmetic-fault pixel union for one block."""
        import numpy as np
        shape = active.shape
        faults = np.zeros(shape, dtype=bool)
        binary = {'Add': np.add, 'Sub': np.subtract, 'Mult': np.multiply, 'Div': np.divide, 'Mod': np.remainder}
        compare = {'Eq': np.equal, 'NotEq': np.not_equal, 'Lt': np.less, 'LtE': np.less_equal, 'Gt': np.greater, 'GtE': np.greater_equal}

        def visit(node, enabled):
            tag = node[0]
            if tag == 'input':
                return arrays[node[1]], validity[node[1]] & enabled
            if tag == 'constant':
                return np.full(shape, node[1], dtype=np.float64), enabled.copy()
            if tag == 'nodata':
                return np.zeros(shape, dtype=np.float64), np.zeros(shape, dtype=bool)
            if tag == 'valid':
                return validity[node[1]].copy(), enabled.copy()
            if tag == 'where':
                cond, known = visit(node[1], enabled)
                left, lv = visit(node[2], enabled & known & cond)
                right, rv = visit(node[3], enabled & known & ~cond)
                return np.where(cond, left, right), known & np.where(cond, lv, rv)
            if tag == 'unary':
                value, known = visit(node[2], enabled)
                return (np.logical_not(value) if node[1] == 'Not' else value if node[1] == 'UAdd' else np.negative(value)), known
            if tag == 'binary':
                left, lv = visit(node[2], enabled)
                right, rv = visit(node[3], enabled)
                known = lv & rv
                with np.errstate(all='ignore'):
                    result = binary[node[1]](left, right)
                bad = known & ~np.isfinite(result)
                if node[1] in ('Div', 'Mod'):
                    bad |= known & (right == 0)
                faults[:] |= bad
                return np.where(known & ~bad, result, 0.0), known & ~bad
            if tag == 'compare':
                values = [visit(n, enabled) for n in node[2]]
                result, known = np.ones(shape, dtype=bool), enabled.copy()
                for i, operator in enumerate(node[1]):
                    result &= compare[operator](values[i][0], values[i + 1][0])
                    known &= values[i][1] & values[i + 1][1]
                return result, known
            if tag == 'logical':
                values = [visit(n, enabled) for n in node[2]]
                # Kleene logic: known false dominates AND; known true dominates OR.
                decisive = np.zeros(shape, dtype=bool)
                all_known = enabled.copy()
                for value, known in values:
                    decisive |= known & (~value if node[1] == 'And' else value)
                    all_known &= known
                if node[1] == 'And':
                    result = np.logical_and.reduce([v for v, _ in values])
                else:
                    result = np.logical_or.reduce([v for v, _ in values])
                return result, enabled & (decisive | all_known)
            raise RuntimeError('Invalid typed expression')

        value, known = visit(self.root, active)
        require(value.shape == known.shape == shape, 'EXPRESSION_NOT_ALLOWED', 'Block shape changed')
        return value, known, faults
