import { applyMiddleware, compose, createStore } from 'redux'
import { thunk } from 'redux-thunk'
import rootReducer from '../reducers/rootReducer.js'

const composeEnhancers = globalThis.__REDUX_DEVTOOLS_EXTENSION_COMPOSE__ ?? compose

export default createStore(rootReducer, composeEnhancers(applyMiddleware(thunk)))
