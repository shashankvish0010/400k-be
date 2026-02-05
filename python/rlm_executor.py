#!/usr/bin/env python3
"""
RLM REPL Executor
Executes LLM-generated Python code in a controlled REPL environment.
Matches the architecture described in the RLM research papers.
"""

import sys
import json
import traceback
from typing import Dict, Any, List, Optional


class RLMEnvironment:
    """REPL environment for RLM execution"""
    
    def __init__(self, context: List[Dict], session_id: str):
        self.context = context
        self.session_id = session_id
        self.globals_dict = self._setup_environment()
        
    def _setup_environment(self) -> Dict[str, Any]:
        """Setup the REPL environment with context and utilities"""
        
        # Helper: Get chunk by index
        def get_chunk(index: int) -> Optional[Dict]:
            """Get chunk by index"""
            if 0 <= index < len(self.context):
                return self.context[index]
            return None
        
        # Helper: Filter chunks by keyword
        def filter_chunks(keyword: str, case_sensitive: bool = False) -> List[int]:
            """
            Filter chunks containing keyword
            Returns list of matching indices
            """
            if not case_sensitive:
                keyword = keyword.lower()
            
            matches = []
            for i, chunk in enumerate(self.context):
                text = chunk.get('text', '')
                if not case_sensitive:
                    text = text.lower()
                if keyword in text:
                    matches.append(i)
            return matches
        
        # Helper: Get chunk text
        def get_chunk_text(index: int) -> str:
            """Get just the text content of a chunk"""
            chunk = get_chunk(index)
            return chunk.get('text', '') if chunk else ''
        
        # Helper: Get chunks by document
        def get_chunks_by_doc(doc_id: str) -> List[int]:
            """Get all chunk indices for a specific document"""
            return [i for i, c in enumerate(self.context) 
                    if c.get('doc_id') == doc_id]
        
        # Helper: Search chunks with regex
        def search_chunks(pattern: str, flags: int = 0) -> List[Dict]:
            """
            Search chunks using regex pattern
            Returns list of {"index": int, "matches": List[str]}
            """
            import re
            results = []
            for i, chunk in enumerate(self.context):
                text = chunk.get('text', '')
                try:
                    matches = re.findall(pattern, text, flags)
                    if matches:
                        results.append({"index": i, "matches": matches})
                except re.error:
                    # Invalid regex pattern
                    pass
            return results
        
        # Context metadata
        total_chunks = len(self.context)
        total_chars = sum(len(c.get('text', '')) for c in self.context)
        document_ids = list(set(c.get('doc_id') for c in self.context 
                                if c.get('doc_id')))
        
        # Build environment
        env = {
            # Context data
            'context': self.context,
            'total_chunks': total_chunks,
            'total_chars': total_chars,
            'document_ids': document_ids,
            
            # Helper functions
            'get_chunk': get_chunk,
            'filter_chunks': filter_chunks,
            'get_chunk_text': get_chunk_text,
            'get_chunks_by_doc': get_chunks_by_doc,
            'search_chunks': search_chunks,
            
            # Answer variable (RLM pattern from papers)
            'answer': {"content": "", "ready": False},
            
            # LLM request queue
            'llm_requests': [],
            
            # Session info
            'session_id': self.session_id,
            
            # Safe built-in modules
            'json': json,
            're': __import__('re'),
            'math': __import__('math'),
            'collections': __import__('collections'),
            'itertools': __import__('itertools'),
            
            # Safe built-in functions
            '__builtins__': self._get_safe_builtins(),
        }
        
        return env
    
    def _get_safe_builtins(self) -> Dict[str, Any]:
        """Return only safe built-in functions"""
        import builtins
        
        # Allowed built-ins
        allowed = {
            'print', 'len', 'range', 'enumerate', 'zip', 'map', 'filter',
            'list', 'dict', 'set', 'tuple', 'str', 'int', 'float', 'bool',
            'min', 'max', 'sum', 'sorted', 'any', 'all', 'isinstance',
            'type', 'abs', 'round', 'pow', 'divmod', 'ord', 'chr',
            'reversed', 'slice', 'getattr', 'hasattr', 'setattr',
            'Exception', 'ValueError', 'KeyError', 'IndexError', 'TypeError',
            'AttributeError', 'RuntimeError', 'StopIteration',
            # Added for defensive programming in generated code
            'NameError', 'ZeroDivisionError', 'SyntaxError',
            'locals', 'globals'  # For error handling and introspection patterns
        }
        
        safe_builtins = {}
        for name in allowed:
            if hasattr(builtins, name):
                safe_builtins[name] = getattr(builtins, name)
        
        # Add safe __import__ with whitelist
        allowed_modules = {'re', 'json', 'math', 'collections', 'itertools'}
        
        def safe_import(name, *args, **kwargs):
            """Only allow importing whitelisted modules"""
            if name in allowed_modules:
                return builtins.__import__(name, *args, **kwargs)
            raise ImportError(f"Import of '{name}' is not allowed for security reasons")
        
        safe_builtins['__import__'] = safe_import
        
        return safe_builtins
    
    def inject_llm_responses(self, responses: List[str]):
        """Inject LLM responses from previous iteration"""
        self.globals_dict['llm_responses'] = responses
    
    def execute(self, code: str) -> Dict[str, Any]:
        """Execute code in the REPL environment"""
        try:
            # Execute the code
            exec(code, self.globals_dict)
            
            return {
                'success': True,
                'answer': self.globals_dict['answer'],
                'llm_requests': self.globals_dict['llm_requests'],
                'error': None
            }
        except Exception as e:
            return {
                'success': False,
                'answer': self.globals_dict['answer'],
                'llm_requests': [],
                'error': {
                    'type': type(e).__name__,
                    'message': str(e),
                    'traceback': traceback.format_exc()
                }
            }


def main():
    """Main entry point for subprocess execution"""
    try:
        # Read input from stdin
        input_data = json.loads(sys.stdin.read())
        
        context = input_data.get('context', [])
        code = input_data.get('code', '')
        llm_responses = input_data.get('llm_responses', [])
        session_id = input_data.get('session_id', 'unknown')
        
        # Create REPL environment
        env = RLMEnvironment(context, session_id)
        
        # Inject LLM responses if available
        if llm_responses:
            env.inject_llm_responses(llm_responses)
        
        # Execute code
        result = env.execute(code)
        
        # Output result as JSON
        print(json.dumps(result), flush=True)
        sys.exit(0)
        
    except Exception as e:
        error_result = {
            'success': False,
            'error': {
                'type': type(e).__name__,
                'message': str(e),
                'traceback': traceback.format_exc()
            }
        }
        print(json.dumps(error_result), flush=True)
        sys.exit(1)


if __name__ == '__main__':
    main()
